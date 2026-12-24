import { Injectable, Logger } from '@nestjs/common';

/**
 * Email seam (§3.4). Real delivery (a provider) is wired later; for now dev/test logs the message and records
 * the LAST sent OTP so tests can assert the flow without a live mailbox. NEVER log the code in production.
 */
@Injectable()
export class EmailService {
  private readonly log = new Logger(EmailService.name);
  /** Test-only: the last OTP handed to sendOtp (so an e2e can complete the 2FA flow). Unused in prod. */
  lastOtp?: { to: string; code: string };

  async sendOtp(to: string, code: string): Promise<void> {
    if (process.env.NODE_ENV === 'production') {
      // TODO: real provider send. Do NOT log the code.
      this.log.log(`OTP email dispatched to ${to}`);
      return;
    }
    this.lastOtp = { to, code };
    this.log.log(`[dev] OTP for ${to}: ${code}`);
  }
}
