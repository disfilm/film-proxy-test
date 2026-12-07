
// fields.config.js — Faz A: taxonomy alanları eklendi
// ✅ FAZ H: FAMILY_TRAITS + PROPAGANDA_TYPES_LIST sabitleri; FIELD_RULES.family_content
//           (propaganda ayrım notuyla).
// SCHEMA_VERSION, semantik karar önbelleği imzasının sürümüdür; tablo şema sürümü değildir.
// TAXONOMY_VERSION ayrı yönetilir (taxonomy.config.js).
import { TAXONOMY_VERSION, SUBGENRES, TROPES, THEMES } from "./taxonomy.config.js";
import SETTINGS from "./settings.js";

const days = (n) => n * 86400;
const sourceDays = (source, field) => days(
  SETTINGS.retention.fieldOverridesDays[field] ?? SETTINGS.retention.fieldDays[source] ?? 90
);
export const SCHEMA_VERSION = 15;
export const FILTER_CACHE_VERSION = Object.freeze({ schema: SCHEMA_VERSION, taxonomy: TAXONOMY_VERSION });

export const CHARACTER_TRAITS_LIST = [
  "male_main", "female_main", "child_main", "lgbt_main",
  "male_support", "female_support", "child_support", "lgbt_support",
  "male_extra", "female_extra", "child_extra", "lgbt_extra",
  "young_main", "middle_main", "old_main", "disabled_main", "animal"
];
export const STORY_DIMENSIONS_LIST = [
  "has_sequel", "is_sequel", "series_sequel", "series_prequel", "series_spinoff",
  "reboot", "film_franchise", "remake",
  "similar_script_version", "same_plot_diff_script", "same_plot_diff_angle"
];

// ✅ FAZ H: Aile rehberi trait listesi (frontend app-defs.js FAMILY_TRAITS ile uyumlu)
export const FAMILY_TRAITS_LIST = [
  "tobacco", "alcohol", "drugs", "sex_nudity", "violence",
  "crimes_against_humanity", "terror", "illegal", "lgbt", "pedophilia",
  "unmarried", "profanity", "disturbing", "racism", "propaganda"
];
// ✅ FAZ H: Propaganda türleri (frontend app-defs.js PROPAGANDA_TYPES ile uyumlu)
export const PROPAGANDA_TYPES_LIST = ["lifestyle", "religious", "political", "ideological", "advertising"];

export const FIELD_DEFS = {
  mdblist: { source: "mdblist", ttl: sourceDays("mdblist", "mdblist"), required: true },
  rotten_tomatoes_tomatometer: { source: "mdblist", ttl: sourceDays("mdblist", "rotten_tomatoes_tomatometer") },
  rotten_tomatoes_popcornmeter: { source: "mdblist", ttl: sourceDays("mdblist", "rotten_tomatoes_popcornmeter") },
  metacritic_metascore: { source: "mdblist", ttl: sourceDays("mdblist", "metacritic_metascore") },
  metacritic_user_score: { source: "mdblist", ttl: sourceDays("mdblist", "metacritic_user_score") },
  letterboxd: { source: "mdblist", ttl: sourceDays("mdblist", "letterboxd") },
  trakt: { source: "mdblist", ttl: sourceDays("mdblist", "trakt") },
  rogerebert: { source: "mdblist", ttl: sourceDays("mdblist", "rogerebert") },
  mdblist_ratings: { source: "mdblist", ttl: sourceDays("mdblist", "mdblist_ratings") },
  parents_guide: { source: "mdblist", ttl: sourceDays("mdblist", "parents_guide") },
  awards_won: { source: "mdblist", ttl: sourceDays("mdblist", "awards_won") },
  awards_nominated: { source: "mdblist", ttl: sourceDays("mdblist", "awards_nominated") },
  reviews: { source: "mdblist", ttl: sourceDays("mdblist", "reviews") },
  formats: { source: "mdblist", ttl: sourceDays("mdblist", "formats") },
  justwatch: { source: "mdblist", ttl: sourceDays("mdblist", "justwatch") },
  release_dates_digital: { source: "mdblist", ttl: sourceDays("mdblist", "release_dates_digital") },
  release_dates_physical: { source: "mdblist", ttl: sourceDays("mdblist", "release_dates_physical") },
  streaming_custom_results: { source: "tavily", ttl: sourceDays("tavily", "streaming_custom_results") },
  site_rating: { source: "site", ttl: sourceDays("site", "site_rating") },
  site_rating_count: { source: "site", ttl: sourceDays("site", "site_rating_count") },
  overview:              { source: "tmdb", ttl: sourceDays("tmdb", "overview") },
  release_date:          { source: "tmdb", ttl: sourceDays("tmdb", "release_date") },
  poster_path:           { source: "tmdb", ttl: sourceDays("tmdb", "poster_path") },
  backdrop_path:         { source: "tmdb", ttl: sourceDays("tmdb", "backdrop_path") },
  vote_average:          { source: "tmdb", ttl: sourceDays("tmdb", "vote_average") },
  vote_count:            { source: "tmdb", ttl: sourceDays("tmdb", "vote_count") },
  actor_count: { source: "tmdb", ttl: sourceDays("tmdb", "actor_count"), required: true },

  genres:                 { source: "tmdb", ttl: sourceDays("tmdb", "genres"), required: true },
  genres_ids:             { source: "tmdb", ttl: sourceDays("tmdb", "genres_ids"), required: true },
  spoken_languages:       { source: "tmdb", ttl: sourceDays("tmdb", "spoken_languages"), required: true },
  spoken_languages_ids:   { source: "tmdb", ttl: sourceDays("tmdb", "spoken_languages_ids"), required: true },
  original_language:      { source: "tmdb", ttl: sourceDays("tmdb", "original_language"), required: true },
  production_countries:   { source: "tmdb", ttl: sourceDays("tmdb", "production_countries"), required: true },
  production_countries_ids: { source: "tmdb", ttl: sourceDays("tmdb", "production_countries_ids"), required: true },
  runtime:                { source: "tmdb", ttl: sourceDays("tmdb", "runtime") },
  adult:                  { source: "tmdb", ttl: sourceDays("tmdb", "adult") },
  budget:                 { source: "tmdb", ttl: sourceDays("tmdb", "budget") },
  revenue:                { source: "tmdb", ttl: sourceDays("tmdb", "revenue") },
  watch_providers:        { source: "tmdb", ttl: sourceDays("tmdb", "watch_providers") },
  production_companies:   { source: "tmdb", ttl: sourceDays("tmdb", "production_companies") },
  production_companies_ids: { source: "tmdb", ttl: sourceDays("tmdb", "production_companies_ids") },
  original_poster_path:   { source: "tmdb", ttl: sourceDays("tmdb", "original_poster_path") },
  director:               { source: "tmdb", ttl: sourceDays("tmdb", "director") },
  director_ids:           { source: "tmdb", ttl: sourceDays("tmdb", "director_ids") },
  writers:                { source: "tmdb", ttl: sourceDays("tmdb", "writers") },
  writers_ids:            { source: "tmdb", ttl: sourceDays("tmdb", "writers_ids") },
  producers:              { source: "tmdb", ttl: sourceDays("tmdb", "producers") },
  cast:                   { source: "tmdb", ttl: sourceDays("tmdb", "cast") },
  cast_ids:               { source: "tmdb", ttl: sourceDays("tmdb", "cast_ids") },
  keywords:               { source: "tmdb", ttl: sourceDays("tmdb", "keywords") },
  keywords_ids:           { source: "tmdb", ttl: sourceDays("tmdb", "keywords_ids") },
  story_locations:    { source: "llm", ttl: sourceDays("llm", "story_locations"), prefer: "metatake" },
  related_films:      { source: "llm", ttl: sourceDays("llm", "related_films"), prefer: "metatake" },
  related_films_detail: { source: "llm", ttl: sourceDays("llm", "related_films_detail"), prefer: "metatake" },
  location_mode:      { source: "llm", ttl: sourceDays("llm", "location_mode"), prefer: "metatake" },
  location_count:     { source: "llm", ttl: sourceDays("llm", "location_count"), prefer: "metatake" },
  story_period:       { source: "llm", ttl: sourceDays("llm", "story_period") },
  story_geography:    { source: "llm", ttl: sourceDays("llm", "story_geography") },
  character_traits:   { source: "llm", ttl: sourceDays("llm", "character_traits") },
  narrative_style:    { source: "llm", ttl: sourceDays("llm", "narrative_style") },
  narrative_pace:     { source: "llm", ttl: sourceDays("llm", "narrative_pace") },
  production_category: { source: "llm", ttl: sourceDays("llm", "production_category") },
  cinema_approach:    { source: "llm", ttl: sourceDays("llm", "cinema_approach") },
  technical_style:    { source: "llm", ttl: sourceDays("llm", "technical_style") },
  sound:              { source: "llm", ttl: sourceDays("llm", "sound") },
  reality:            { source: "llm", ttl: sourceDays("llm", "reality") },
  story_dimensions:   { source: "llm", ttl: sourceDays("llm", "story_dimensions") },
  family_content:     { source: "llm", ttl: sourceDays("llm", "family_content") },
  night_ratio:        { source: "llm", ttl: sourceDays("llm", "night_ratio") },
  day_ratio:          { source: "llm", ttl: sourceDays("llm", "day_ratio") },
  indoor_ratio:       { source: "llm", ttl: sourceDays("llm", "indoor_ratio") },
  dialogue_density:   { source: "llm", ttl: sourceDays("llm", "dialogue_density") },
  color_ratio:        { source: "llm", ttl: sourceDays("llm", "color_ratio") },
  aspect_ratio:       { source: "llm", ttl: sourceDays("llm", "aspect_ratio") },
  season:             { source: "llm", ttl: sourceDays("llm", "season") },
  color_style:        { source: "llm", ttl: sourceDays("llm", "color_style") },
  subgenres:          { source: "llm", ttl: sourceDays("llm", "subgenres") },
  tropes:             { source: "llm", ttl: sourceDays("llm", "tropes") },
  themes:             { source: "llm", ttl: sourceDays("llm", "themes") },
  omdb_ratings:       { source: "omdb", ttl: sourceDays("omdb", "omdb_ratings") },
  imdbRating:         { source: "omdb", ttl: sourceDays("omdb", "imdbRating") },
  imdbVotes:          { source: "omdb", ttl: sourceDays("omdb", "imdbVotes") },
  imdbID:             { source: "omdb", ttl: sourceDays("omdb", "imdbID") },
  omdb_directors:     { source: "omdb", ttl: sourceDays("omdb", "omdb_directors") },
  actors:             { source: "omdb", ttl: sourceDays("omdb", "actors") },
  rated:              { source: "omdb", ttl: sourceDays("omdb", "rated") },
  awards:             { source: "omdb", ttl: sourceDays("omdb", "awards") },
  metascore:          { source: "omdb", ttl: sourceDays("omdb", "metascore") },
  boxOffice:          { source: "omdb", ttl: sourceDays("omdb", "boxOffice") },
  omdb_poster:        { source: "omdb", ttl: sourceDays("omdb", "omdb_poster") },
  original_work:      { source: "wikidata", ttl: sourceDays("wikidata", "original_work") },
  filming_locations:  { source: "wikidata", ttl: sourceDays("wikidata", "filming_locations") },
  filming_countries:  { source: "wikidata", ttl: sourceDays("wikidata", "filming_countries") },
  awards_ids:         { source: "wikidata", ttl: sourceDays("wikidata", "awards_ids") },
  nominated_ids:      { source: "wikidata", ttl: sourceDays("wikidata", "nominated_ids") },
  dialogue_density_subtitle: { source: "subtitles", ttl: sourceDays("subtitles", "dialogue_density_subtitle") },
  filmmap_locations:  { source: "filmmap", ttl: sourceDays("filmmap", "filmmap_locations") },
  metatake_locations: { source: "metatake", ttl: sourceDays("metatake", "metatake_locations") },
  metatake_confidence:{ source: "metatake", ttl: sourceDays("metatake", "metatake_confidence") },
  commons_images:     { source: "commons", ttl: sourceDays("commons", "commons_images") },
  web_evidence:       { source: "tavily", ttl: sourceDays("tavily", "web_evidence") }
};

// ============================================================
// FAZ A: TAXONOMY_LLM_FIELDS — forceAll'dan AYRI tutulur.
// Bu alanlar SADECE kullanıcı ilgili taksonomi filtresini aktif ettiğinde
// AI'ya gönderilir. forceAll çağrısında DAHİL EDİLMEZ.
// ============================================================
export const TAXONOMY_LLM_FIELDS = ["subgenres", "tropes", "themes"];

// Mevcut LLM_FIELDS — taxonomy HARİÇ tutulur.
export const LLM_FIELDS = Object.entries(FIELD_DEFS)
  .filter(([, d]) => d.source === "llm")
  .map(([k]) => k)
  .filter(k => !TAXONOMY_LLM_FIELDS.includes(k));

export const VALID_SOURCES = [...new Set(Object.values(FIELD_DEFS).map(d => d.source))];

// Taxonomy sürümü tek noktadan export (research.js / filters.js ihtiyaç duyarsa)
export { TAXONOMY_VERSION };

const _CHAR_TRAITS_JSON = CHARACTER_TRAITS_LIST.map(x => `"${x}"`).join(",");
const _STORY_DIMS_JSON = STORY_DIMENSIONS_LIST.map(x => `"${x}"`).join(",");
const _FAMILY_TRAITS_JSON = FAMILY_TRAITS_LIST.map(x => `"${x}"`).join(",");
const _PROPAGANDA_TYPES_JSON = PROPAGANDA_TYPES_LIST.map(x => `"${x}"`).join(",");

// Taksonomi alanlarında yalnızca birkaç örnek slug vermek yeterli değildir:
// research.js dönen değerleri gerçek whitelist ile doğrular ve listedışı
// değerleri reddeder. Bu nedenle AI prompt'una her kategori için tam slug
// listesi eklenir. İsim/açıklama eklenmediği için prompt gereksiz büyümez.
function taxonomySlugRule(field, entries, description) {
  const slugs = entries.map(entry => entry.slug).filter(Boolean);
  return `${field}: string[] — ${description}\n` +
    `YALNIZCA aşağıdaki geçerli slug değerlerini kullan; slug'ları çevirme, ` +
    `yeniden yazma veya listedışı değer üretme. Emin değilsen boş dizi döndür.\n` +
    `Geçerli slug listesi (${slugs.length}): [${slugs.map(x => `"${x}"`).join(", ")}]`;
}

export const FIELD_RULES = {
  narrative_style: `narrative_style: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["multi","reverse","linear","flashback","end_first","mid_first","no_end","alt_end","alt_narr"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: Anlatı YAPISI ile TEMPO ayrıdır. "hızlı" / "yavaş" / "tempo" buraya DEĞİL, narrative_pace alanına girer.`,

  narrative_pace: `narrative_pace: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["fast","slow"]
- fast: Çok fazla olayın olduğu hareketli hikâye. Hızlı kurgu, yüksek olay yoğunluğu.
- slow: Çok az olayın olduğu durgun hikâye. Yavaş tempolu, uzun planlar.
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: Anlatının YAPISI (linear, flashback, multi vb.) buraya DEĞİL, narrative_pace alanına girer.`,

  production_category: `production_category: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["amateur","indie","big","bmovie","studio","propaganda"]
- amateur: Amatör yapım, çok düşük bütçe, öğrenci/amatör ekip.
- indie: Bağımsız film, stüdyo dışı, küçük bütçeli.
- big: Büyük prodüksiyon, 100M$+ bütçe, geniş ekip.
- bmovie: Düşük bütçeli tür sineması (B movie).
- studio: Klasik stüdyo filmi (Hollywood/benzeri).
- propaganda: İdeolojik/propaganda amaçlı film.
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: Sanat filmi, avangart, Dogme 95 gibi sinemasal akımlar buraya DEĞİL, cinema_approach alanına girer.`,

  cinema_approach: `cinema_approach: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["art","avant","dogme"]
- art: Sanat filmi, deneysel anlatım, festival odaklı, "art-house" geleneği.
- avant: Avangart film, deneysel/anti-anlatı, biçimsel yenilik arayışı.
- dogme: Dogme 95 manifestosuna uygun (Lars von Trier & Thomas Vinterberg, 1995).
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: Film TÜRÜ (dram, komedi) ve yapım BÜYÜKLÜĞÜ (indie, big) buraya DEĞİL.`,

  technical_style: `technical_style: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["handheld","static_camera","tracking_shot","steadicam","crane_shot","aerial_shot","zoom","pan_tilt"]
- handheld: El kamerası — kameranın operatör tarafından elde taşınması.
- static_camera: Sabit kamera — kameranın sabit konumda kullanılması.
- tracking_shot: Takip çekimi — kameranın karakteri veya nesneyi takip etmesi.
- steadicam: Steadicam — hareket sırasında dengeli ve akıcı görüntü.
- crane_shot: Vinç çekimi — kameranın vinç veya jib sistemiyle yükselip alçalması.
- aerial_shot: Havadan çekim — drone, helikopter veya benzeri araçlarla çekim.
- zoom: Zoom kullanımı — optik yakınlaştırma/uzaklaştırmanın belirgin kullanımı.
- pan_tilt: Pan / tilt — kameranın yatay veya dikey eksende döndürülmesi.
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: SADECE KAMERA kullanım teknikleri. Ses/müzik buraya DEĞİL, sound alanına girer.
SINIFLANDIRMA İLKESİ: Bir tekniğin filmde yalnızca bir kez görülmesi yeterli DEĞİLDİR.`,

  sound: `sound: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["ambient","music","rare_music","no_music","effects","voiceover_ext","voiceover_int","silent","dubbed"]
- ambient: Sürekli doğal ortam gürültüsü.
- music: Yoğun müzik kullanımı.
- rare_music: Nadir/az müzikli film — müzik sadece kritik anlarda kullanılmış.
- no_music: Müziksiz film — film boyunca hiç müzik yok.
- effects: Yoğun gürültülü efekt kullanımı.
- voiceover_ext: Dış ses kullanımı.
- voiceover_int: İç ses kullanımı.
- silent: Sessiz film — hiç ses yok (no_music'ten FARKLI; no_music'te ses var ama müzik yok).
- dubbed: Ses dublajı çoğunlukla stüdyoda yapılmış.
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.
DİKKAT: silent (hiç ses yok) ile no_music (ses var, müzik yok) FARKLIDIR.`,

  season: `season: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["winter","summer","spring","autumn"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  reality: `reality: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["true","mostly_true","inspired","realistic","fictional","utopic"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  story_geography: `story_geography: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["city","town","village","mountain","desert","steppe","forest","seaside","riverside","opensea","air"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  story_period: `story_period: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["bc","c1"..."c19","d1900"..."d2020","future"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  character_traits: `character_traits: string[] — İKİ AŞAMALI:
1) ÖNCE zorunlu 17 slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): [${_CHAR_TRAITS_JSON}]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin (örn: "erkek dedektif", "yozlaşmış polis", "kadın avukat") — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  story_dimensions: `story_dimensions: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): [${_STORY_DIMS_JSON}]
TANIMLAR:
- is_sequel: Kendisi bir devam filmi.
- has_sequel: Bu filmin bir devam filmi çekilmiştir.
- reboot: Bir film serisinin hikâyesini veya evrenini SIFIRDAN başlatan yeni başlangıç.
- film_franchise: Ortak evrende geçen, birbirine bağlı birden fazla filmden oluşan marka/seri.
- remake: Belirli bir filmin RESMİ yeniden çevrimi.
- series_sequel / series_prequel / series_spinoff: Dizi bağlantıları.
- similar_script_version / same_plot_diff_script / same_plot_diff_angle: Aynı hikâyeyi farklı anlatan filmler.
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  color_style: `color_style: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["black_white","color","mostly_color","mostly_bw","blue_filter","yellow_filter","selective_color","colorized","limited_palette","sepia","mono_tint","bw_red_accent","mixed_bw_color"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  location_mode: `location_mode: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["single","mostly_single","few","many"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  aspect_ratio: `aspect_ratio: string[] — İKİ AŞAMALI:
1) ÖNCE şu slug listesinden en az birini seç (filtre eşleşmesi bunlarla yapılır): ["1:1","1.33:1","1.37:1","1.66:1","1.78:1","1.85:1","2.00:1","2.20:1","2.35:1","2.39:1","2.76:1"]
2) SONRA istediğin kadar serbest açıklama ekleyebilirsin — bunlar filtrelenmez, kartta bilgi olarak gösterilir.`,

  // ✅ FAZ H: Aile rehberi — propaganda ayrım notu eklendi.
  family_content: `family_content: nesne — her trait için {"intensity": "none|few|side|main", "approach": "bad|neutral|legit"}.
Geçerli trait anahtarları: [${_FAMILY_TRAITS_JSON}]
- intensity: none=hiç yok, few=birkaç sahne, side=yan konu (yoğun), main=ana konu (çok yoğun).
- approach: bad=kötü gösteriyor, neutral=tarafsız kalıyor, legit=meşrulaştırıyor.
CİNSELLİK VE ÇIPLAKLIK ÖZEL KURALI:
- sex_nudity trait'i için "details": {"include": ["sexual_touch","kissing","sex","penetration","male_genital","female_genital","female_breast","male_butt","female_butt","extreme_nudity","mild_nudity"]} alanını her zaman üret.
- include yalnızca filmde gerçekten görülen/yer alan ayrıntı slug'larını içersin; tespit edilen yoksa boş dizi kullan.
- Slug açıklamaları: sexual_touch=cinsel temas; kissing=öpüşme; sex=sevişme; penetration=penetrasyon; male_genital=erkek cinsel organı görünmesi; female_genital=kadın cinsel organı görünmesi; female_breast=kadın göğsü/emzirme organı görünmesi; male_butt=erkek kalçası görünmesi; female_butt=kadın kalçası görünmesi; extreme_nudity=aşırı çıplaklık; mild_nudity=hafif/az çıplaklık.
- Sadece ima, diyalog veya film dışı bilgiye dayanarak ayrıntı işaretleme; filmdeki görünür/işlenen içeriği değerlendir.
PROPAGANDA ÖZEL KURALI:
- propaganda trait'i için ek olarak "details": {"include": ["lifestyle"|"religious"|"political"|"ideological"|"advertising", ...]} ve isteğe bağlı "freeText": "serbest açıklama" eklenir.
- Geçerli propaganda türleri: [${_PROPAGANDA_TYPES_JSON}]
- ÖNEMLİ AYRIM: "Propaganda" = bir görüşü, ideolojiyi, ürünü veya yaşam tarzını SİSTEMATİK olarak teşvik eden film. Siyasi/politik film, eleştirel film, tarihî olay anlatan film PROPAGANDA DEĞİLDİR.
- Propaganda tespiti için 3 soru: (1) Film bir görüşü sistematik olarak teşvik ediyor mu, yoksa sadece tasvir mi ediyor? (2) Karşıt görüşe yer veriyor mu? (Veriyorsa propaganda değildir.) (3) İzleyiciyi belirli bir eyleme/yönelime teşvik etmeyi amaçlıyor mu?
- Emin değilsen "none" yaz, uydurma.`,

  subgenres: taxonomySlugRule(
    "subgenres", SUBGENRES,
    "Filmin TMDB ana türünün daha özel bir alt kategorisi. TMDB ana türünü tekrarlama veya değiştirme."
  ),
  tropes: taxonomySlugRule(
    "tropes", TROPES,
    "Filmde anlamlı yeri olan anlatı motifi, olay örgüsü kalıbı, karakter arketipi veya ilişki kalıbı. Tek seferlik tesadüfi bir unsur yeterli değildir; temayla karıştırma."
  ),
  themes: taxonomySlugRule(
    "themes", THEMES,
    "Filmin temel düşüncesi, insani meselesi, toplumsal veya felsefi konusu. Olay örgüsü motifini tema olarak sınıflandırma."
  )
};

export const SEMANTIC_FIELDS = [
  "story_period", "story_geography", "character_traits",
  "narrative_style", "narrative_pace", "production_category", "cinema_approach", "technical_style",
  "sound", "reality",
  "story_dimensions", "family_content", "season", "aspect_ratio",
  "original_work", "color_style", "location_mode",
  "subgenres", "tropes", "themes"
];
export const RATIO_FIELDS = ["day_ratio", "indoor_ratio", "dialogue_density"];
export const LOCATION_FIELDS = ["location_count"];
export const DETERMINISTIC_FILTERS = [
  "yearMin", "yearMax", "runtimeMin", "runtimeMax", "imdbMin", "imdbMax", "imdbVotesMin",
  "tmdbMin", "tmdbMax", "tmdbVotesMin", "genres", "original_language", "spoken_languages", "production_countries",
  "rated", "company", "keywords", "award", "director", "writers", "cast"
];
export const METATAKE_FIELDS = ["story_locations", "related_films", "related_films_detail", "location_mode", "location_count"];
export const FILMMAP_FIELDS = ["filmmap_locations", "filming_locations"];
