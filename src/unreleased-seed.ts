/**
 * The unreleased albums the production library held on 2026-11-29 (id, release date, parent), seeded once into the held map
 * so the first /changes calls delete them from Ether even when no stored copy remains. Entries whose date has passed are skipped.
 */
export const UNRELEASED_SEED: ReadonlyArray<{ id: string; releaseSec: number; parentId: string }> = [
  { id: "al-1048188182", releaseSec: 1796342400, parentId: "ar-94450" },
  { id: "al-1059211442", releaseSec: 1796342400, parentId: "ar-108420982" },
  { id: "al-1075528902", releaseSec: 1796342400, parentId: "ar-108420982" },
  { id: "al-1148086041", releaseSec: 1796428800, parentId: "ar-108420982" },
  { id: "al-1137605451", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1137650811", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1137650881", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1137934001", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1138788981", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1139375621", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142017561", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142017591", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142017641", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142831281", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142831291", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142831301", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1142831311", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1144540171", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1147186331", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1149226781", releaseSec: 1796947200, parentId: "ar-108420982" },
  { id: "al-1150794351", releaseSec: 1797552000, parentId: "ar-108420982" },
  { id: "al-1156373801", releaseSec: 1797552000, parentId: "ar-108420982" },
  { id: "al-1120458122", releaseSec: 1800576000, parentId: "ar-5254467" },
  { id: "al-928146541", releaseSec: 1801180800, parentId: "ar-210651" },
  { id: "al-1125618532", releaseSec: 1801785600, parentId: "ar-527" },
  { id: "al-1145163341", releaseSec: 1804809600, parentId: "ar-108420982" },
];
