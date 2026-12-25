import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { IsString, Length, Matches, MaxLength, MinLength } from 'class-validator';
import { Public } from './public.decorator';
import { AuthService } from './auth.service';
import { CsrfService } from './csrf.service';
import { LoginRateLimiter } from './login-rate-limiter.service';
import { EmailService } from './email.service';
import { MongoService } from '../mongo/mongo.service';
import { OrgService } from '../org/org.service';
import { DelegatedTokenCache } from './obo/delegated-token-cache.service';
import { LoginDto } from './dto/login.dto';
import { generateOtpCode, newOtpChallenge, verifyOtp, OTP_LENGTH, type OtpChallenge } from './otp';

class TwoFactorDto {
  @IsString() @Length(OTP_LENGTH, OTP_LENGTH) code!: string;
}

class RegisterDto {
  @IsString() @MinLength(3) @MaxLength(64) @Matches(/^[A-Za-z0-9._@+-]+$/, { message: 'username has invalid characters' }) username!: string;
  // strong-enough password: length + a mix; the real strength bar is length (argon2id hashed)
  @IsString() @MinLength(12) @MaxLength(200) @Matches(/[A-Za-z]/, { message: 'password needs a letter' }) @Matches(/[0-9]/, { message: 'password needs a digit' }) password!: string;
}

const otpPepper = () => process.env.OTP_PEPPER ?? (process.env.SESSION_SECRET as string);
const requires2fa = (): boolean => process.env.REQUIRE_2FA === 'true';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly csrf: CsrfService,
    private readonly limiter: LoginRateLimiter,
    private readonly email: EmailService,
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    // W4 OBO: evict this session's cached OBO tokens (subject + delegated) on logout (§5c, T6). @Global OboModule.
    private readonly oboCache: DelegatedTokenCache,
  ) {}

  /**
   * Self-serve registration (public, per-IP rate-limited to bound mass-signup abuse). Creates the user at the
   * least-privileged role and, when the tenant store is available, provisions their first Free org so they land
   * in a workspace. Does NOT auto-login (they sign in next, completing 2FA if required).
   */
  @Public()
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto, @Req() req: Request): Promise<{ username: string }> {
    const key = `register:${req.ip ?? 'unknown'}`;
    const rl = this.limiter.check(key);
    if (!rl.allowed) throw new HttpException({ message: 'Too many sign-ups, try again later', retryAfterSec: rl.retryAfterSec }, HttpStatus.TOO_MANY_REQUESTS);
    this.limiter.fail(key); // each registration attempt counts toward the per-IP cap (success or not)

    const user = await this.auth.register(dto.username, dto.password); // idempotent: resumes a half-completed signup
    if (this.mongo.isConnected()) {
      await this.orgs.ensureFirstOrg(user.id, `${user.username}'s workspace`); // idempotent → resumable, no orphan
    }
    return { username: user.username };
  }

  /**
   * Complete a login: rotate the session id (anti-fixation) and set the authenticated identity. `twoFactorVerified`
   * is set ONLY when the OTP 2nd factor actually passed (codex) — a single-factor session created while 2FA was off
   * must NOT carry the flag, so enabling REQUIRE_2FA later invalidates it (the guard then requires the flag).
   */
  private async establishSession(req: Request, user: { id: string; username: string; role: string }, twoFactorVerified: boolean): Promise<void> {
    await new Promise<void>((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.authSource = 'password'; // decision D14 — every session records how it was issued
    req.session.createdAt = Date.now();
    if (twoFactorVerified) req.session.twoFactorVerifiedAt = Date.now();
  }

  /** Bootstrap the CSRF token for the SPA. Public + safe method. */
  @Public()
  @Get('csrf')
  csrfToken(@Req() req: Request, @Res({ passthrough: true }) res: Response): { csrfToken: string } {
    return { csrfToken: this.csrf.generateToken(req, res) };
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
  ): Promise<{ username: string; role: string } | { twoFactorRequired: true }> {
    const key = req.ip ?? 'unknown';

    const rl = this.limiter.check(key);
    if (!rl.allowed) {
      throw new HttpException(
        { message: 'Too many attempts, try again later', retryAfterSec: rl.retryAfterSec },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.auth.validate(dto.username, dto.password);
    if (!user) {
      this.limiter.fail(key);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Email-OTP 2FA: password verified, but DON'T authenticate yet — issue a code and stash a pending challenge.
    // The IP limiter is NOT reset here (codex): brute-force pressure stays on until the 2nd factor is proven, so
    // re-issuing fresh OTP challenges can't escape the per-IP rate limit.
    if (requires2fa()) {
      const code = generateOtpCode();
      const ch = newOtpChallenge(code, otpPepper(), new Date());
      // fresh session id for the pending state; userId stays unset until the code is verified
      await new Promise<void>((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
      req.session.pendingOtp = { userId: user.id, username: user.username, role: user.role, codeHash: ch.codeHash, expiresAt: ch.expiresAt.toISOString(), attempts: 0 };
      await this.email.sendOtp(user.username, code); // username doubles as the email destination until the email field lands
      return { twoFactorRequired: true };
    }

    await this.establishSession(req, user, false); // single factor (2FA off) — NOT 2FA-verified
    this.limiter.reset(key); // full auth achieved (after the session is established)
    return { username: user.username, role: user.role };
  }

  /** Second factor: verify the emailed OTP against the pending challenge, then complete the login. */
  @Public()
  @Post('login/2fa')
  @HttpCode(HttpStatus.OK)
  async loginTwoFactor(@Body() dto: TwoFactorDto, @Req() req: Request): Promise<{ username: string; role: string }> {
    const key = req.ip ?? 'unknown';
    const rl = this.limiter.check(key); // throttle the 2nd factor per IP too (codex), not only the per-challenge cap
    if (!rl.allowed) throw new HttpException({ message: 'Too many attempts, try again later', retryAfterSec: rl.retryAfterSec }, HttpStatus.TOO_MANY_REQUESTS);

    const pending = req.session.pendingOtp;
    if (!pending) throw new UnauthorizedException('no pending two-factor challenge');
    const challenge: OtpChallenge = { codeHash: pending.codeHash, expiresAt: new Date(pending.expiresAt), attempts: pending.attempts };
    const result = verifyOtp(challenge, dto.code, otpPepper(), new Date());
    if (!result.ok) {
      this.limiter.fail(key); // a bad/expired 2FA attempt counts toward the per-IP brute-force limit
      // expired/locked/used → drop the challenge so a new login is required; a mismatch keeps it but records the attempt
      if (result.reason === 'mismatch') pending.attempts = result.attempts;
      else delete req.session.pendingOtp;
      throw new UnauthorizedException(`two-factor ${result.reason}`);
    }
    const user = { id: pending.userId, username: pending.username, role: pending.role };
    delete req.session.pendingOtp; // single-use
    await this.establishSession(req, user, true); // 2FA verified; regenerates the session id again (anti-fixation)
    this.limiter.reset(key); // full 2FA achieved — clear brute-force pressure after the session is established
    return { username: user.username, role: user.role };
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    // W4 OBO (§5c, T6): drop this session's cached OBO tokens (subject + all delegated) BEFORE destroying the session,
    // so a delegated Azure token never outlives the session that minted it (defense-in-depth beyond the TTL backstop).
    this.oboCache.evictSession(req.sessionID);
    await new Promise<void>((resolve, reject) => req.session.destroy(err => err ? reject(new ServiceUnavailableException('Could not sign out — please retry')) : resolve()));
    res.clearCookie('idlezero.sid');
  }

  @Get('me')
  me(@Req() req: Request): { username?: string; role?: string } {
    // GATEWAY mode: there is no api session — the identity is the verified context, and the GLOBAL platform
    // role is the DB-resolved binding SessionAuthGuard stamped for it (codex authz model). The UI derives
    // platform-admin nav from this role in BOTH modes, so it must be the users.role truth, never the org role.
    const r = req as Request & { gatewayPrincipal?: boolean; authRole?: string | null; gatewayContext?: { username?: string; email?: string; userId?: string } };
    if (r.gatewayPrincipal) {
      return { username: r.gatewayContext?.username ?? r.gatewayContext?.email ?? r.gatewayContext?.userId, role: r.authRole ?? undefined };
    }
    return { username: req.session.username, role: req.session.role };
  }

  /**
   * The caller's egress IP as the SERVER saw it (create-box wizard autofill: "SSH allowed from" = <ip>/32 —
   * owner-requested guidance, 2026-07-05). Session-auth'd (global guard). `req.ip` is proxy-aware ('trust proxy'
   * in app.setup — the same source the org IP-allowlist trusts); Express reports IPv4 behind the Node dual-stack
   * socket as IPv6-mapped (`::ffff:1.2.3.4`), so normalize that back to the plain IPv4 the CIDR grammar expects.
   */
  @Get('my-ip')
  myIp(@Req() req: Request): { ip: string | null; private: boolean } {
    const ip = normalizeEgressIp(req.ip);
    // HONESTY (owner bug 2026-07-05: localhost access → the server sees the Docker-bridge 172.22.0.1, NOT the
    // user's internet egress): a PRIVATE-range caller IP is flagged so the client knows this address is NOT what
    // Azure will see and can fall back to a browser-side public-IP lookup instead of autofilling a LAN address.
    return { ip, private: ip !== null && isPrivateIp(ip) };
  }
}

/** `::ffff:1.2.3.4` → `1.2.3.4`; a real IPv6 or missing ip → passthrough/null (the client only autofills IPv4). */
export function normalizeEgressIp(ip: string | undefined | null): string | null {
  if (!ip) return null;
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return m ? m[1] : ip;
}

/** Non-routable/self ranges an Azure NSG source could never usefully be: RFC1918 + loopback + link-local +
 *  CGNAT (100.64/10) + IPv6 loopback/ULA/link-local. */
export function isPrivateIp(ip: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
}
