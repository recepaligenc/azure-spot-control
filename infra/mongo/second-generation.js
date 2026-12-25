/* Which stored records use the second name generation ("IdleZero" names, packages/api/src/azure/ownership-names.ts)?
 *
 * One answer for the two tools that would let an older build open this database again: infra/mongo/logins-back.js and
 * scripts/idlezero-move (`reverse`). An older build cannot read these records, so either tool refuses while one exists.
 * A setup attempt counts in EVERY state: a stopped one can still be finished, and may have left access rules in Azure.
 *
 * Loaded with mongosh `load()`. Returns collection names and counts only, never a document's content.
 */
/* global globalThis */
globalThis.secondGenerationRecords = (database) => {
  const CODE = /^i[0-9a-f]{24}$/; // an ownership code of generation 2 starts with "i"
  const WHERE = [
    [/^o_.+_accounts$/, { spOrgNonce: CODE }],
    [/^o_.+_cloud_connections$/, {
      $or: [
        ...['ownershipNonce', 'control.nonce', 'schedule.nonce', 'billing.ownershipNonce'].map((field) => ({ [`aws.${field}`]: CODE })),
        { 'gcp.poolId': /^idlezero-/ },
      ],
    }],
    [/^o_.+_express_attempts$/, { nameGeneration: { $gte: 2 } }],
    [/^o_.+_domains$/, { nameGeneration: { $gte: 2 } }],
  ];
  const found = [];
  for (const collection of database.getCollectionNames().sort()) {
    for (const [name, filter] of WHERE) {
      if (!name.test(collection)) continue;
      const count = database.getCollection(collection).countDocuments(filter);
      if (count > 0) found.push({ collection, count });
    }
  }
  return found;
};
