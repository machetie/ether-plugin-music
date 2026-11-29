/**
 * The unreleased albums the production library held on 2026-11-29 (id, release date, parent, title), seeded once into the held map
 * so the first /changes calls delete them from Ether even when no stored copy remains. Entries whose date has passed are skipped.
 * `readd: false`: delete only, never brought back on release day (al-1156373801 is the track-less twin of al-1150794351).
 */
export const UNRELEASED_SEED: ReadonlyArray<{ id: string; releaseSec: number; parentId: string; title: string; readd?: boolean }> = [
  { id: "al-1048188182", releaseSec: 1796342400, parentId: "ar-94450", title: "Ashes & Gold" },
  { id: "al-1059211442", releaseSec: 1796342400, parentId: "ar-108420982", title: "Keep Pressing On: 25 Years of Dualtone" },
  { id: "al-1075528902", releaseSec: 1796342400, parentId: "ar-108420982", title: "Soundcity Joburg - South Africa's Township Soul 1969-1981 (Analog Africa No.47)" },
  { id: "al-1148086041", releaseSec: 1796428800, parentId: "ar-108420982", title: "Eggshell Riddim" },
  { id: "al-1137605451", releaseSec: 1796947200, parentId: "ar-108420982", title: "The Art of Mnml, Vol. 2" },
  { id: "al-1137650811", releaseSec: 1796947200, parentId: "ar-108420982", title: "Deepah!" },
  { id: "al-1137650881", releaseSec: 1796947200, parentId: "ar-108420982", title: "Infectious House, Vol. 4" },
  { id: "al-1137934001", releaseSec: 1796947200, parentId: "ar-108420982", title: "Artist Choices, Vol. 10" },
  { id: "al-1138788981", releaseSec: 1796947200, parentId: "ar-108420982", title: "Afterhour Chronicles, Vol. 2" },
  { id: "al-1139375621", releaseSec: 1796947200, parentId: "ar-108420982", title: "Bassism, Vol. 1" },
  { id: "al-1142017561", releaseSec: 1796947200, parentId: "ar-108420982", title: "Bass Banger Buffet, Vol. 13" },
  { id: "al-1142017591", releaseSec: 1796947200, parentId: "ar-108420982", title: "Jack in the Groove, Vol. 10" },
  { id: "al-1142017641", releaseSec: 1796947200, parentId: "ar-108420982", title: "Discodinner, Menu Nineteen" },
  { id: "al-1142831281", releaseSec: 1796947200, parentId: "ar-108420982", title: "Tech House Journeys, Vol. 12" },
  { id: "al-1142831291", releaseSec: 1796947200, parentId: "ar-108420982", title: "Progressive House Waves, Vol. 14" },
  { id: "al-1142831301", releaseSec: 1796947200, parentId: "ar-108420982", title: "Midnight Grooves in the House, Vol. 12" },
  { id: "al-1142831311", releaseSec: 1796947200, parentId: "ar-108420982", title: "Turn-Up Tunes, Vol. 14" },
  { id: "al-1144540171", releaseSec: 1796947200, parentId: "ar-108420982", title: "Anti Xmas 8" },
  { id: "al-1147186331", releaseSec: 1796947200, parentId: "ar-108420982", title: "Sacred Afro House, Vol.05" },
  { id: "al-1149226781", releaseSec: 1796947200, parentId: "ar-108420982", title: "300, Pt. 3" },
  { id: "al-1150794351", releaseSec: 1797552000, parentId: "ar-108420982", title: "Family Affair Vol.6" },
  { id: "al-1156373801", releaseSec: 1797552000, parentId: "ar-108420982", title: "Family Affair Vol.6", readd: false },
  { id: "al-1120458122", releaseSec: 1800576000, parentId: "ar-5254467", title: "Heart on a Wire" },
  { id: "al-928146541", releaseSec: 1801180800, parentId: "ar-210651", title: "Burn Like The Sun" },
  { id: "al-1125618532", releaseSec: 1801785600, parentId: "ar-527", title: "Paris Rising" },
  { id: "al-1145163341", releaseSec: 1804809600, parentId: "ar-108420982", title: "Cracking the Code, Vol. 1" },
];
