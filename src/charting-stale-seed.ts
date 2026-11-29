/** Albums that carried "Charting" from earlier builds' seeds and that the chart refresh never recorded, so nothing else would clear them.
 * [album id, parent artist id as the acceptance found it]. One-time clear in refreshChartNow, skipping any on the current chart; the
 * re-send goes under the parent the host row has (read back), so the second column is informational.
 * Source: stale-charting-ids.tsv (CT 399 acceptance) plus Nina Simone and Autumn, which the acceptance found tagged off the chart. */
export const STALE_CHARTING_ALBUMS: ReadonlyArray<readonly [string, string]> = [
  ["al-9410100", "ar-115"],
  ["al-9410086", "ar-115"],
  ["al-302127", "ar-27"],
  ["al-1103662682", "ar-12246"],
  ["al-9410160", "ar-115"],
  ["al-1002561451", "ar-11152580"],
  ["al-1440805", "ar-4762"],
  ["al-673968231", "ar-525046"],
  ["al-1121904292", "ar-11152580"],
  ["al-837961612", "ar-134790"],
  ["al-9410098", "ar-115"],
  ["al-1119445672", "ar-6404"],
  ["al-472604565", "ar-468748"],
  ["al-910510411", "ar-134790"],
  ["al-771060011", "ar-5603027"],
  ["al-996462431", "ar-12246"],
  ["al-837881302", "ar-14867123"],
  ["al-937796461", "ar-181157207"],
  ["al-960835341", "ar-392039431"],
  ["al-103047822", ""],
  ["al-1074853542", ""],
];
