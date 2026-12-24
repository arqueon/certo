import { bestEffort, failureReason, issuanceFailure } from '../../../utils/issuance-outcome';

/**
 * Scheduled Issuance Scanner
 *
 * Processes pending scheduled issuances whose scheduledDate has arrived.
 * Called daily from bootstrap (setInterval) and on-demand via the
 * POST /api/scheduled-issuances/run-check endpoint.
 */

export default () => ({
  /**
   * Find all pending issuances whose scheduledDate is now or in the past.
   */
  async findDue(): Promise<any[]> {
    return strapi.entityService.findMany('api::scheduled-issuance.scheduled-issuance' as any, {
      filters: {
        status: 'pending',
        scheduledDate: { $lte: new Date().toISOString() },
      } as any,
    });
  },

  /**
   * Process a single scheduled issuance: issue the credential and update status.
   */
  async processOne(item: any): Promise<boolean> {
    let attempted = false;
    const update = (data: Record<string, unknown>) =>
      strapi.entityService.update('api::scheduled-issuance.scheduled-issuance' as any, item.id, { data: data as any });
    try {
      const achievement = await strapi.entityService.findOne('api::achievement.achievement', item.achievementId, {
        populate: ['creator'],
      });

      if (!achievement) {
        await strapi.entityService.update('api::scheduled-issuance.scheduled-issuance' as any, item.id, {
          data: { status: 'failed', failureReason: `Achievement ${item.achievementId} not found` } as any,
        });
        return false;
      }

      const creatorId = (achievement as any).creator?.id;
      if (item.scheduledById && creatorId
        && !(await strapi.service('api::profile.multi-tenancy').userOwnsProfile(item.scheduledById, creatorId))) {
        await strapi.entityService.update('api::scheduled-issuance.scheduled-issuance' as any, item.id, {
          data: { status: 'failed', failureReason: 'The scheduling user may no longer use the issuer profile' } as any,
        });
        return false;
      }

      const credentialService = strapi.service('api::credential.credential');
      const recipient = await (credentialService as any).findOrCreateRecipientProfile({
        email: item.recipientEmail,
        name: item.recipientName || item.recipientEmail.split('@')[0],
      });

      // Take the item out of the queue first. If the process stops or the
      // result cannot be saved, the next scan must not issue it again.
      await update({ status: 'failed', failureReason: 'The issuance started but its result was not saved. Check whether the credential exists before scheduling it again.' });

      attempted = true;
      const { credential } = await credentialService.issue(
        achievement,
        recipient,
        [],
        item.expirationDate ? new Date(item.expirationDate).toISOString() : undefined,
        item.scheduledById ?? undefined,
      );

      // The credential is complete: nothing below makes this a failed issuance.
      await bestEffort(strapi, `saving scheduled item #${item.id} as issued (${credential.credentialId})`, () =>
        update({ status: 'issued', issuedCredentialId: credential.credentialId, failureReason: null }));

      await bestEffort(strapi, `scheduled_issuance.issued audit entry for item #${item.id}`, () =>
        strapi.service('api::audit-log-entry.audit-log').record({
          action: 'scheduled_issuance.issued',
          entityType: 'scheduled-issuance',
          entityId: String(item.id),
          metadata: { credentialId: credential.credentialId, recipientEmail: item.recipientEmail },
        }));

      strapi.log.info(`[scheduled-issuance] Issued credential ${credential.credentialId} to ${item.recipientEmail} (scheduled item #${item.id})`);
      return true;
    } catch (err: any) {
      strapi.log.error(`[scheduled-issuance] Failed to process item #${item.id}: ${failureReason(err)}`);
      await bestEffort(strapi, `saving scheduled item #${item.id} as failed`, () =>
        update({ status: 'failed', failureReason: issuanceFailure(err, attempted).message }));
      return false;
    }
  },

  /**
   * Run the full daily check — finds all due issuances and processes them.
   */
  async runDailyCheck(): Promise<{ processed: number; issued: number; failed: number }> {
    const due = await this.findDue();
    let issued = 0;
    let failed = 0;

    for (const item of due) {
      const success = await this.processOne(item);
      if (success) issued++;
      else failed++;
    }

    strapi.log.info(`[scheduled-issuance] Daily check: ${due.length} due, ${issued} issued, ${failed} failed`);
    return { processed: due.length, issued, failed };
  },
});
