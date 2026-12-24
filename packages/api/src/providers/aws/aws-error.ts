/**
 * PURE domain — map a raw AWS SDK error to the SAME small `AzureErrorCode` taxonomy the rest of the system already
 * consumes (design §4.2). The name `AzureErrorCode` is historical: it is the canonical, provider-agnostic error
 * taxonomy (`azure-error.ts`) from which `SpotBlockClass` derives — reusing it (instead of a parallel AWS enum)
 * is what makes a spot block class IDENTICAL across clouds and impossible to silently degrade to generic `failed`
 * (DOMAIN §4 anti-collapse). The 5 distinct spot signals stay distinct:
 *   capacity ≠ quota ≠ spot_price_too_low ≠ sku_region_unavailable ≠ (the non-spot bucket) failed/auth/network.
 *
 * Raw AWS SDK errors can echo ARNs / account ids / credential fragments — NEVER surface the raw message to a
 * client or persist it; map to the safe category here and let `safeAzureMessage` render the human string (§5.3).
 * Zero I/O; a misclassification reproduces from a single error fixture with no AWS infra (§3.7 reproduce-by-test).
 */
import type { AzureErrorCode } from '../../azure/azure-error';

/** A loose view of an AWS SDK v3 error (we read only the fields we trust). `name`/`Code` carry the AWS error code. */
interface RawAwsError {
  name?: unknown; // AWS SDK v3 surfaces the error code as `name` (e.g. 'InsufficientInstanceCapacity')
  Code?: unknown; // some shapes carry it as `Code`
  code?: unknown; // node-level codes (ENOTFOUND/ETIMEDOUT) and a few legacy shapes
  message?: unknown;
  $metadata?: { httpStatusCode?: number };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Map a raw AWS error → the canonical `AzureErrorCode`. ORDER MATTERS — quota BEFORE capacity (a quota cap needs
 * operator ACTION, not a wait-for-capacity retry), price BEFORE the generic sku/capacity buckets. Each spot class
 * stays DISTINCT: never collapse `quota`/`spot_price_too_low`/`sku_region_unavailable` into `capacity`.
 */
export function classifyAwsError(err: unknown): AzureErrorCode {
  const e = (err ?? {}) as RawAwsError;
  // AWS SDK v3: the error code is on `name`; older/wrapped shapes use `Code`/`code`.
  const awsCode = str(e.name) || str(e.Code) || str(e.code);
  const codeLc = awsCode.toLowerCase();
  const msg = str(e.message).toLowerCase();
  const status = e.$metadata?.httpStatusCode;

  // Node-level connectivity codes first (a DNS/timeout failure must NOT fall through to `not_found`).
  if (awsCode === 'ENOTFOUND' || awsCode === 'ETIMEDOUT' || awsCode === 'ECONNREFUSED') return 'network';

  // THROTTLE before quota — AWS's throttle codes (RequestLimitExceeded / Throttling) are transient `network`,
  // NOT a quota cap. They share the `…LimitExceeded` suffix with quota codes, so they MUST be matched first or a
  // throttle would be misclassified as a permanent quota block (the test caught exactly this).
  if (
    /requestlimitexceeded|throttling|throttlingexception|toomanyrequests|slowdown|requestthrottled/.test(codeLc) ||
    /rate exceeded|request rate|throttl/.test(msg)
  ) {
    return 'network';
  }

  // AUTH — expired/invalid AssumeRole session, signature, bad token. `UnauthorizedOperation` is AWS's 403-shaped
  // authz failure but is surfaced as `forbidden` below (authenticated-but-not-allowed); the auth bucket is for a
  // credential that could not authenticate at all.
  if (
    status === 401 ||
    /expiredtoken|invalidclienttokenid|signaturedoesnotmatch|incompletesignature|tokenrefreshrequired|authfailure|invalidaccesskeyid/.test(
      codeLc,
    ) ||
    /security token.*expired|the security token included in the request is/.test(msg)
  ) {
    return 'auth_failed';
  }

  // FORBIDDEN — authenticated but not authorized (IAM deny / AccessDenied / UnauthorizedOperation).
  if (
    status === 403 ||
    /accessdenied|unauthorizedoperation|accessdeniedexception|notauthorized|forbidden/.test(codeLc) ||
    /not authorized to perform|access denied/.test(msg)
  ) {
    return 'forbidden';
  }

  // QUOTA (raise the limit — operator ACTION) BEFORE capacity. EC2/spot quota codes + Service-Quotas wording.
  if (
    /maxspotinstancecountexceeded|instancelimitexceeded|vcpulimitexceeded|spotmaxfleetrequestlimitexceeded|limitexceeded/.test(
      codeLc,
    ) ||
    /quota|exceeds? the (maximum|limit)|maximum number of|service limit/.test(msg)
  ) {
    return 'quota';
  }

  // SPOT PRICE TOO LOW (raise the bid — a retry/another-AZ will NOT help) BEFORE capacity/sku.
  if (
    /spotmaxpricetoolow|maxspotpricetoolow|bidpricetoolow/.test(codeLc) ||
    /spot.*price.*(below|too low|lower than)|max.*price.*(below|too low)|your spot request price/.test(msg)
  ) {
    return 'spot_price_too_low';
  }

  // SKU/INSTANCE-TYPE NOT OFFERED in this AZ/region (≠ transient capacity) — change instance type/region.
  if (
    /^unsupported$/.test(codeLc) ||
    /unsupportedoperation|instancetypenotsupported/.test(codeLc) ||
    /not supported in (your |the )?(requested |this )?(availability zone|region|az)|is not supported|no longer supported in/.test(
      msg,
    )
  ) {
    return 'sku_region_unavailable';
  }

  // CAPACITY (wait/retry, or another type/AZ/region) — AWS's transient "no spot capacity NOW".
  if (
    /insufficientinstancecapacity|spotmaxpriceunavailable|capacitynotavailable|insufficientcapacity|insufficienthostcapacity/.test(
      codeLc,
    ) ||
    /insufficient (instance )?capacity|capacity.*not available|there is no spot capacity/.test(msg)
  ) {
    return 'capacity';
  }

  // NOT FOUND — instance/resource id does not exist (also the IDOR-scoped read result).
  if (
    status === 404 ||
    /invalidinstanceid\.notfound|invalidinstanceid\.malformed|notfound|nosuch/.test(codeLc) ||
    /does not exist|not found/.test(msg)
  ) {
    return 'not_found';
  }

  // Remaining connectivity → network (transient; the M6 retry honors backoff; never a fake spot class). The
  // throttle codes are already handled above (before quota); this catches timeout/DNS/connection messages.
  if (/timeout|timed out|network|connection|getaddrinfo|econn/.test(msg)) {
    return 'network';
  }

  return 'unknown';
}
