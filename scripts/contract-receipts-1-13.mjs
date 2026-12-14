// Contract-gate receipts (MSGR-1.13-SERVER):
//   node scripts/contract-receipts-1-13.mjs --kit <gantry checkout> --instance <MSGR board dir>
// Checks the server-owned profile/avatar/discovery proposal contracts/msgr-1-13-server.yaml against the
// MSGR-2.15-IOS pending-consumer fixture and the legacy mobile-client fixture, with the engine in
// scripts/contract-receipts-lib.mjs. Writes test/contracts/receipts-msgr-1-13.json, which
// src/profiles/profile-contract.test.ts and src/discovery/discovery-contract.test.ts pin to the current
// proposal, fixture and mutation bytes.
import { pathToFileURL } from 'node:url'
import { collectReceipts, runReceiptsCli } from './contract-receipts-lib.mjs'

/** The receipts config for MSGR-1.13-SERVER: its nine assigned names and the two expectation fixtures. */
export const config = Object.freeze({
  ticket: 'MSGR-1.13-SERVER',
  generatedBy: 'scripts/contract-receipts-1-13.mjs',
  contractNames: Object.freeze([
    'msgr-server-profile-put-request-v1',
    'msgr-server-profile-get-response-v1',
    'msgr-server-avatar-upload-url-request-v1',
    'msgr-server-avatar-upload-url-response-v1',
    'msgr-server-avatar-blob-put-v1',
    'msgr-server-discovery-pepper-response-v1',
    'msgr-server-discovery-numbers-request-v1',
    'msgr-server-discovery-numbers-response-v1',
    'msgr-server-discoverability-request-v1',
  ]),
  proposalFile: 'contracts/msgr-1-13-server.yaml',
  storeName: 'msgr-1-13-server.yaml',
  receiptsFile: 'test/contracts/receipts-msgr-1-13.json',
  mutationsFile: 'test/contracts/mutations-msgr-1-13.json',
  // The legacy pair has no store record of its own, so it is an expectation fixture, never live coverage.
  // MSGR-2.15-IOS and the other desktop/iOS consumers have registered their own records since MSGR-1.13
  // (the lib labels them registered-store); the retained 2.15 expectation fixture stays in test/contracts/
  // unedited and is no longer replayed.
  consumerFixtures: Object.freeze([
    { key: 'LEGACY-MSGR-2.8-ANDROID-2.9-IOS', coverage: 'expectation-fixture', file: 'test/contracts/legacy-mobile.expectation.yaml', storeName: 'legacy-msgr-2-8-android-2-9-ios.yaml' },
  ]),
  // The mobile-owned records the proposal maps against (different, unversioned names). Never edited here.
  legacyRecords: Object.freeze([
    { key: 'MSGR-2.8-ANDROID', record: 'contracts/msgr-2-8-android.yaml', note: 'legacy producer of the unversioned names; left intact' },
    { key: 'MSGR-2.9-IOS', record: 'contracts/msgr-2-9-ios.yaml', note: 'legacy producer/consumer of the unversioned names; left intact' },
  ]),
})

export const collect = (paths) => collectReceipts(config, paths)

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runReceiptsCli(config)
