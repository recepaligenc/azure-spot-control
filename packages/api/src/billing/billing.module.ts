import { Module } from '@nestjs/common';
import { OrgModule } from '../org/org.module';
import { BillingService } from './billing.service';
import { StripeService } from './stripe.service';
import { EntitlementService } from './entitlement.service';
import { BillingController, StripeWebhookController } from './billing.controller';
import { MembersController } from './members.controller';
import { PlatformBillingController, PlatformOrgsController } from './platform-billing.controller';
import { PlatformReconcileJobService } from './platform-reconcile-job.service';
import { BillingAdmissionRepo } from './billing-admission.repo';
import { BillingAdmissionService } from './billing-admission.service';

/** Billing/entitlements. MongoService is global; OrgModule provides the org guards for the org-bound surface.
 *  The Stripe webhook controller is public (signature-authenticated). */
@Module({
  imports: [OrgModule],
  controllers: [BillingController, StripeWebhookController, MembersController, PlatformBillingController, PlatformOrgsController],
  providers: [BillingService, StripeService, EntitlementService, PlatformReconcileJobService, BillingAdmissionRepo, BillingAdmissionService],
  exports: [BillingService, StripeService, EntitlementService, BillingAdmissionService],
})
export class BillingModule {}
