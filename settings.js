// settings.js — Film Keşif Motoru backend merkezi çalışma ayarları.
// Kaynak: 02.12.2026 tarihli tarama ZIP'indeki mevcut backend dosyaları.
// Bu dosya tek başına ayarları TANIMLAR; mevcut modüllerin bu dosyayı
// import etmesi ayrı entegrasyon adımıdır. İlk değerler mevcut davranışı korur.
// API anahtarı, token, parola, DB URL veya başka bir secret burada tutulmaz.

const SETTINGS = {
  // Bu ayar, meta değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  meta: {
    // Bu yapılandırmanın şema sürümüdür; biçim değişikliklerinde artırılır, uygulama sürümüyle karıştırılmaz.
    configVersion: 2,
    // true ise merkezi ayarların başlangıç değerleri eski varsayılan davranışı korumak üzere seçilmiştir.
    defaultsPreserveCurrentBehavior: true,
    // Bu ayarların çıkarıldığı kaynak kod/ZIP anlık görüntüsünün tarihidir; çalışma zamanında kullanılmaz.
    sourceSnapshot: "2026-12-03",
    // Bu nesnenin kapsadığı ayarların kapsamını ve henüz tamamlanmamış denetim durumunu açıklayan dahili nottur.
    scope: "report-derived settings; unresolved literal audit remains",
  },

  // Bu ayar, security değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  security: {
    // Bu ayar, auth değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    auth: {
      // Parola türetmede PBKDF2 yineleme sayısıdır; artırmak saldırılara karşı maliyeti ve giriş süresini artırır.
      pbkdf2Iterations: 100000,
      // Oturumun geçerlilik süresidir (saniye); artırmak oturumların daha uzun açık kalmasına neden olur.
      sessionTtlSeconds: 30 * 86400,
      // Hesap kurtarma tokenının geçerli kalacağı süredir (saniye).
      recoveryTokenTtlSeconds: 900,
      // Hesap kilidi uygulanmadan önce izin verilen başarısız giriş denemesi sayısıdır.
      maxFailedLoginAttempts: 15,
      // Başarısız giriş sınırı aşılınca uygulanacak kilit süresidir (saniye).
      failedLoginLockSeconds: 900,
    },

  },

  // Bu ayar, user preferences değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  userPreferences: {
    // Backend kullanıcı tercihlerinde kabul edilen dil kodlarıdır; frontend ui.languages ile eşleştirilmelidir.
    supportedLanguages: ["tr", "en", "ar"],
    // Backend tarafından kaydedilmesine izin verilen tema kimlikleridir; frontend ui.themes ile aynı olmalıdır.
    supportedThemes: [
      "default",
      "theme-roman",
      "theme-ottoman",
      "theme-seljuk",
      "theme-andalus",
      "theme-byzantine",
      "theme-egypt",
      "theme-persian",
      "theme-greek",
    ],
    // Kullanıcı henüz dil seçmediyse uygulanacak dil kodudur; desteklenen dillerden biri olmalıdır.
    defaultLanguage: "tr",
    // Kullanıcı tema tercihi yoksa backend tarafından atanacak tema kimliğidir.
    defaultTheme: "default",
  },

  // Bu ayar, cors değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  cors: {
    // CORS üzerinden API erişimine izin verilen tam origin adresleridir; protokol ve alan adı birebir yazılmalıdır.
    allowedOrigins: [
      "https://disfilm.github.io",
      "https://film-proxy-test.vercel.app",
    ],
    // CORS ön uç isteğinde izin verilen HTTP yöntemleridir; yeni yöntem eklemek API güvenlik yüzeyini genişletir.
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    // Tarayıcının CORS isteklerinde göndermesine izin verilen HTTP başlıklarıdır.
    allowHeaders: ["Content-Type", "Authorization"],
    // Tarayıcının CORS preflight yanıtını önbellekte tutacağı süredir (saniye).
    maxAgeSeconds: 86400,
    // CORS yanıtında çerez/kimlik bilgisi gönderimine izin verilip verilmediğidir.
    credentials: true,
    // Kimlik bilgileri açıkken wildcard origin kullanımını belirler; güvenlik nedeniyle false kalmalıdır.
    allowWildcardWithCredentials: false,
  },

  // Bu ayar, social değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  social: {
    // Yöneticiyle iletişim isteği hız sınırıdır; windowSeconds zaman penceresi, maxRequests izin verilen istek sayısıdır.
    contactAdminRateLimit: { windowSeconds: 3600, maxRequests: 5 },
    // Mesaj gönderme işlemi için zaman penceresi ve azami istek sayısıdır.
    messagesRateLimit: { windowSeconds: 3600, maxRequests: 20 },
    // Bir yanıtta listelenecek en fazla yorum sayısıdır.
    commentsListMaxItems: 100,
    // Bir yanıtta listelenecek en fazla mesaj sayısıdır.
    messagesListMaxItems: 100,
  },

  // LLM/AI kaynaklı alanların saklanma süresidir (gün).
  llm: {
    // Bu ayar, gemini değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    gemini: {
      // Sağlayıcıda sırayla denenebilecek model kimlikleridir; erişilebilir ve API tarafından desteklenen modeller kullanılmalıdır.
      modelChain: [
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
      ],
      // Model zincirinde özel seçim yapılmadığında kullanılacak ilk/varsayılan model kimliğidir.
      defaultModel: "gemini-3.8-flash",
      // Hafif Gemini modellerine iki istek arasında uygulanacak asgari bekleme süresidir (milisaniye).
      liteMinGapMs: 4000,
      // Standart Gemini modellerine iki istek arasında uygulanacak asgari bekleme süresidir (milisaniye).
      standardMinGapMs: 12000,
      // Gemini akış yanıtı için zaman aşımı süresidir (milisaniye).
      streamTimeoutMs: 25000,
    },
    // Cloudflare Workers AI ikinci sağlayıcıdır; Gemini sonrasında, Groq'tan önce denenir.
    cloudflare: {
      modelChain: [
        "@cf/meta/llama-3.1-8b-instruct-fast",
        "@cf/google/gemma-4-26b-a4b-it",
        "@cf/qwen/qwen3.8-27b",
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        "@cf/openai/gpt-oss-120b"
      ],
      defaultModel: "@cf/meta/llama-3.1-8b-instruct-fast",
      embeddingModel: "@cf/baai/bge-m3",
      baseUrl: "https://api.cloudflare.com/client/v4/accounts",
      dailyNeuronLimit: 10000,
      // Daha düşük öncelikli görevler üst öncelikli işler için kota bırakır.
      priorityCeilings: { critical: 10000, high: 8000, normal: 6000, low: 4000 },
      reservationSafetyFactor: 1.25,
      timeoutMs: 25000,
      gatewayLogPayload: false,
      neuronsPerMillionTokens: {
        "@cf/meta/llama-3.1-8b-instruct-fast": { input: 4119, output: 34868 },
        "@cf/google/gemma-4-26b-a4b-it": { input: 9091, output: 27273 },
        "@cf/qwen/qwen3.8-27b": { input: 40909, output: 290909 },
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { input: 26668, output: 204805 },
        "@cf/openai/gpt-oss-120b": { input: 31818, output: 68182 },
        "@cf/baai/bge-m3": { input: 1075, output: 0 },
        "@cf/moondream/moondream3.1-9B-A2B": { input: 27273, output: 90909 },
        "@cf/meta/llama-3.2-11b-vision-instruct": { input: 4410, output: 61493 }
      },
      visionModelChain: [
        "@cf/meta/llama-3.2-11b-vision-instruct",
        "@cf/google/gemma-4-26b-a4b-it",
        "@cf/qwen/qwen3.8-27b"
      ]
    },
    // Bu ayar, groq değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    groq: {
      // Sağlayıcıda sırayla denenebilecek model kimlikleridir; erişilebilir ve API tarafından desteklenen modeller kullanılmalıdır.
      modelChain: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
      // Model zincirinde özel seçim yapılmadığında kullanılacak ilk/varsayılan model kimliğidir.
      defaultModel: "openai/gpt-oss-120b",
      // Groq tarafında dakikadaki token kullanımı için ayrılan yaklaşık bütçedir; hesabın gerçek kota sınırlarını aşmayın.
      tpmBudget: 7000,
      // Groq ücretsiz katmanında model başına paylaşılan istek limitleri (anahtar başına değildir).
      requestsPerMinutePerModel: 10,
      requestsPerDayPerModel: 100,
      requestLimitsEffectiveAt: "2026-12-14T00:00:00Z",
      // Bu karakter sayısının altındaki istemlerin kısa istem olarak değerlendirilmesi için kullanılan eşiktir.
      shortPromptThresholdChars: 2500,
    },
    // Bir LLM işleminin tamamlanması için ayrılan genel azami süredir (milisaniye).
    deadlineMs: 60000,
    // Toplam LLM zaman/token bütçesinin Gemini tarafına ayrılan oranıdır; 0–1 aralığında olmalıdır.
    geminiBudgetRatio: 0.6,
    // Gemini dışındaki sağlayıcılara ayrılan süre bütçesinin Workers AI payıdır; Groq kalan süreyi kullanır.
    cloudflareBudgetRatio: 0.25,
    // Dakikalık istek limiti ön kontrol bilgisinin bellekte tutulacağı süredir (milisaniye).
    rpmSoftCheckCacheTtlMs: 5000,
    // Başarısız sağlayıcı isteklerinin yeniden denenme politikasını tanımlar.
    retry: {
      // Tekrar denemeler arasındaki bekleme süresinin hesaplanma yöntemidir.
      strategy: "exponential",
      // Gecikmenin hesaplama kuralını açıklayan dokümantasyon metnidir; gerçek uygulama mantığıyla tutarlı olmalıdır.
      formula: "min(maxDelayMs, baseDelayMs * attempt)",
      // Üstel/artan tekrar beklemesinin başlangıç gecikmesidir (milisaniye).
      baseDelayMs: 200,
      // Tekrar denemelerinde uygulanabilecek en yüksek bekleme süresidir (milisaniye).
      maxDelayMs: 1000,
      // Hız sınırı hatalarında yeniden denemeden önce uygulanacak sabit ek beklemedir.
      rateLimitDelayMs: 0,
      // Geçersiz istek hataları için yapılandırılmış bekleme süresidir; bu tür hatalar genellikle tekrar denenmemelidir.
      invalidRequestDelayMs: 0,
      // Sağlayıcı Retry-After süresi bildirmezse kullanılacak yedek bekleme süresidir.
      retryAfterFallbackMs: 60000,
    },
    // Metin uzunluğundan yaklaşık token sayısı hesaplanırken kullanılan karakter/token katsayısıdır.
    tokenEstimateCharsPerToken: 4,
    // LLM istem şablonlarının önbellekte tutulma süresidir (milisaniye).
    templateCacheTtlMs: 60000,
  },

  // Bu ayar, research değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  research: {
    // Film haritası/kaynak aşamasında işlenecek azami film öğesi sayısıdır.
    filmMapMaxItems: 3,
    // Araştırmanın ikinci aşamasında işlenecek en fazla grup sayısıdır.
    stage2MaxGroups: 3,
    // Film zenginleştirme işlemlerinin aynı anda yürütülebilecek azami sayısıdır; yükseltmek API yükünü artırır.
    enrichmentConcurrency: 4,
    // Tek çalıştırmada altyazı kaynaklarından diyalog yoğunluğu hesaplanacak azami film sayısıdır.
    subtitleDensityMaxMoviesPerRun: 5,
    // Backend tarafında kabul edilen kullanıcı yapay zekâ talimatının azami uzunluğudur; frontend sınırıyla aynı tutulmalıdır.
    aiInstructionMaxChars: 300,
    // Araştırma sonucunda üretilebilecek sayısal profil alanlarının alt/üst sınırlarıdır; oranlar yüzde, sayımlar adet olarak değerlendirilir.
    numericBounds: {
      // Film süresinin gündüz olarak sınıflandırılan bölümünün yüzde aralığıdır.
      day_ratio: { min: 0, max: 100 },
      // Film süresinin gece olarak sınıflandırılan bölümünün yüzde aralığıdır.
      night_ratio: { min: 0, max: 100 },
      // Film süresinin iç mekân olarak sınıflandırılan bölümünün yüzde aralığıdır.
      indoor_ratio: { min: 0, max: 100 },
      // Genel diyalog yoğunluğu yüzdesinin kabul aralığıdır.
      dialogue_density: { min: 0, max: 100 },
      // Altyazıdan hesaplanan diyalog yoğunluğu yüzdesinin kabul aralığıdır.
      dialogue_density_subtitle: { min: 0, max: 100 },
      // Hikâyedeki/filmdeki konum sayısı için kabul edilen aralıktır.
      location_count: { min: 1, max: 100 },
    },
    // AI/kaynak araştırması sonuçlarını kabul etmek için gereken kanıt ve güven eşikleridir.
    evidence: {
      // Görsel analizde güvenilir değerlendirme için gereken en az örnek kare sayısıdır.
      minimumVisualSamples: 8,
      // Analiz edilen örneklerin temsil etmesi gereken asgari kapsama oranıdır (0–1).
      minimumCoverage: 0.55,
      // Sayısal profil alanının kabulü için gereken asgari güven puanıdır (0–1).
      numericFieldConfidence: 0.55,
      // Üslup/tarz alanlarının kabulü için gereken asgari güven puanıdır (0–1).
      styleFieldConfidence: 0.6,
      // Görsel analiz ile metinsel kaynak arasındaki fark bu eşiği aşarsa çelişki kabul edilir.
      visualTextConflictDifference: 25,
      // Kaynak türlerine göre atanacak güven katsayılarıdır; 0–1 aralığındadır.
      sourceConfidence: {
        // Kodda sabit/veritabanından gelen deterministik bilgi için güven katsayısıdır.
        STATIC: 0.95,
        // Wikidata kaynağından alınan bilgiye atanacak güven katsayısıdır.
        WIKIDATA: 0.9,
        // Altyazı analizinden elde edilen bilgiye atanacak güven katsayısıdır.
        SUBTITLES: 0.9,
        // Dil modeli tarafından üretilen bilgiye atanacak güven katsayısıdır.
        LLM: 0.7,
      },
    },
    // Araştırma aşamaları arasında taşınan yanıt verilerinin boyut/sayı sınırlarıdır; azaltmak payloadı küçültür.
    payload: {
      // Film genel bakış/açıklama metninin payload içine alınabilecek azami karakter sayısıdır.
      overviewMaxChars: 400,
      // Araştırmanın ilk aşamasında taşınacak genel bakış metninin karakter üst sınırıdır.
      stage1OverviewMaxChars: 300,
      // Payload içinde tutulabilecek en fazla tür sayısıdır.
      genresMaxItems: 10,
      // Payload içinde tutulabilecek en fazla yönetmen sayısıdır.
      directorMaxItems: 3,
      // Payload içinde tutulabilecek en fazla oyuncu sayısıdır.
      castMaxItems: 3,
      // Payload içinde tutulabilecek en fazla yapım ülkesi sayısıdır.
      productionCountriesMaxItems: 5,
      // Payload içinde tutulabilecek en fazla anahtar kelime sayısıdır.
      keywordsMaxItems: 12,
      // Eski deterministik veriden taşınabilecek en fazla alan sayısıdır.
      staleDeterministicFieldsMaxItems: 6,
      // Araştırmanın 2B aşamasında işlenecek en fazla alan sayısıdır.
      stage2bFieldsMaxItems: 6,
      // Bir sonucun nedenini açıklayan metin için karakter üst sınırıdır.
      reasonMaxChars: 200,
      // Hata mesajlarının kullanıcıya/yanıta aktarılabilecek azami karakter sayısıdır.
      errorMessageMaxChars: 200,
    },
  },

  // Bu ayar, sources değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  mdblist: {
    enabled: true,
    apiBaseUrl: "https://api.mdblist.com",
    accountCount: 3,
    requestTimeoutMs: 15000,
    maxAttempts: 3,
    retryBaseDelayMs: 1500,
    accountCooldownSeconds: 900,
    dailySoftLimit: 900,
    shortWindowSeconds: 300,
    shortWindowSoftLimit: 900,
    workerConcurrencyPerAccount: 1,
    workerLeaseSeconds: 180,
    workerItemsPerInvocation: 3,
    taskMaxAttempts: 4,
    parentGuideSources: ["imdb", "commonsense", "community_votes", "ai_estimates"],
    // MDBList yorumları UI'ya aktarılmadan önce yerel kalite kontrolünden geçirilir.
    reviewQuality: {
      enabled: true,
      minimumTextChars: 120,
      minimumWords: 20,
      minimumUniqueWordRatio: 0.35,
      maximumItems: 30,
      deduplicate: true,
    },
    fieldsTtlDays: 30,
  },

  // Ekşi Sözlük seçilmiş Türkçe film entry'leri. İstekler sıralı yapılır ve uygulama veritabanında önbelleğe alınır.
  eksi: {
    enabled: true,
    // Başlıkta bu orana göre yorum hedefi hesaplanır; min/max sınırları uygulanır.
    selectionRatio: 0.05,
    minEntries: 10,
    maxEntries: 50,
    entriesPerPage: 10,
    maxPagesPerMovie: 40,
    maxEntriesPerAuthor: 1,
    minimumTopicMatchScore: 75,
    requestDelayMs: 750,
    fetchTimeoutMs: 10000,
    maxExecutionMs: 45000,
    cacheTtlSeconds: 14 * 86400,
    userAgent: "Disfilm/1.0 (+https://disfilm.github.io)",
    quality: {
      minimumTextChars: 150,
      minimumWords: 20,
      minimumUniqueWordRatio: 0.35,
    },
  },

  sources: {
    // Kaynak isteği için ayrıca süre tanımlanmamışsa kullanılacak genel zaman aşımıdır (milisaniye).
    defaultFetchTimeoutMs: 18000,
    // Harici veri sağlayıcılarına özel istek zaman aşımı süreleridir; alt değerler milisaniyedir.
    providerTimeoutMs: {
      // TMDB kaynaklı alanların saklanma süresidir (gün).
      tmdb: 18000,
      // OMDb kaynaklı alanların saklanma süresidir (gün).
      omdb: 18000,
      // Tavily araştırma kaynaklı alanların saklanma süresidir (gün).
      tavily: 20000,
      // FilmMap sağlayıcısı isteğinin azami yanıt bekleme süresidir (milisaniye).
      filmMap: 10000,
      // MetaTake arama isteğinin azami yanıt bekleme süresidir (milisaniye).
      metaTakeSearch: 10000,
      // MetaTake film ayrıntısı isteğinin azami yanıt bekleme süresidir (milisaniye).
      metaTakeFilm: 10000,
      // MetaTake üzerinden alınabilecek azami konum kaydı sayısıdır.
      metaTakeLocations: 10000,
      // Wikidata kaynaklı alanların saklanma süresidir (gün).
      wikidata: 18000,
      // Wikidata görsel sorgusunun azami yanıt bekleme süresidir (milisaniye).
      wikidataImages: 18000,
      // OpenSubtitles arama isteğinin azami bekleme süresidir (milisaniye).
      openSubtitlesSearch: 15000,
      // OpenSubtitles oturum açma isteğinin azami bekleme süresidir (milisaniye).
      openSubtitlesLogin: 10000,
      // OpenSubtitles indirme bağlantısı isteğinin azami bekleme süresidir (milisaniye).
      openSubtitlesDownload: 15000,
      // OpenSubtitles altyazı dosyası indirme/okuma isteğinin azami bekleme süresidir (milisaniye).
      openSubtitlesFile: 15000,
      // SubSource arama isteğinin azami bekleme süresidir (milisaniye).
      subSourceSearch: 15000,
      // SubSource altyazı dosyası isteğinin azami bekleme süresidir (milisaniye).
      subSourceFile: 15000,
      // SubDL arama isteğinin azami bekleme süresidir (milisaniye).
      subDlSearch: 15000,
      // SubDL altyazı dosyası isteğinin azami bekleme süresidir (milisaniye).
      subDlFile: 15000,
      // Crawlora görsel isteğinin azami bekleme süresidir (milisaniye).
      crawlora: 20000,
      // Görsel örneği indirme isteğinin azami bekleme süresidir (milisaniye).
      visualImageFetch: 15000,
      // Görsel analiz için Gemini isteğinin azami bekleme süresidir (milisaniye).
      visualGemini: 25000,
      // Görsel analiz için Groq isteğinin azami bekleme süresidir (milisaniye).
      visualGroq: 25000,
    },
    // Sağlayıcı Retry-After süresi bildirmezse kullanılacak yedek bekleme süresidir.
    retryAfterFallbackMs: 60000,
    // Tavily araştırma kaynaklı alanların saklanma süresidir (gün).
    tavily: {
      // Tavily arama API uç noktasıdır; sağlayıcının resmi endpoint adresi kullanılmalıdır.
      endpoint: "https://api.tavily.com/search",
      // Tavily istekleri için zaman aşımı süresidir (milisaniye).
      timeoutMs: 20000,
      // Conservative per-key soft cap. Confirm each Tavily account's plan
      // before raising this value; process-local limits are not global across Vercel instances.
      // Her Tavily API anahtarı için süreç içi dakikalık yumuşak istek sınırıdır; plan kotasına göre ayarlayın.
      maxRequestsPerMinutePerKey: 80,
      // Aynı Tavily anahtarıyla ardışık istekler arasında beklenecek asgari süredir (milisaniye).
      minIntervalMsPerKey: 750,
      // Bir Tavily sorgusunun farklı denemeler dahil en fazla kaç kez gönderileceğidir.
      maxAttemptsPerQuery: 3,
      // Tavily tekrar denemelerinde kullanılacak başlangıç bekleme süresidir (milisaniye).
      baseBackoffMs: 1000,
      // Tavily tekrar denemeleri için bekleme süresinin ulaşabileceği üst sınırdır.
      maxBackoffMs: 30000,
      // Tavily hız sınırı yanıtında süre belirtilmezse kullanılacak bekleme süresidir.
      rateLimitFallbackMs: 60000,
      // Kimlik doğrulama hatası veren Tavily anahtarının tekrar kullanılmadan önce bekletileceği süredir.
      authCooldownMs: 3600000,
      // Kotası dolan Tavily anahtarının yeniden denenmeden önce devre dışı tutulacağı süredir.
      quotaCooldownMs: 21600000,
      // Tek bir Tavily aramasından istenecek azami sonuç sayısıdır.
      maxResults: 5,
      // Tavily aramasının derinlik seviyesidir; sağlayıcının desteklediği basic/advanced gibi değerleri kullanın.
      searchDepth: "basic",
      // Tavily sonuçlarından alınan içerik metninin işlenecek azami karakter sayısıdır.
      maxContentChars: 1800,
      // Aynı anda yürütülebilecek Tavily sorgusu sayısıdır; artırmak kota ve eşzamanlılık yükünü yükseltir.
      maxParallelQueries: 3,
    },
    // Sağlayıcı anahtarlarının belirli hata türlerinden sonra bekletilme süreleridir (milisaniye).
    keyCooldownMs: {
      // TMDB yetkilendirme hatası veren anahtarın tekrar denenmeden önce bekletileceği süredir.
      tmdbUnauthorized: 86400000,
      // OMDb yetkilendirme hatası veren anahtarın tekrar denenmeden önce bekletileceği süredir.
      omdbUnauthorized: 3600000,
      // TMDB/OMDb geçici ağ veya 5xx hatası veren anahtarın kısa süre bekletilme süresidir.
      transientFailure: 30000,
      // Tavily yetkilendirme hatası veren anahtarın tekrar denenmeden önce bekletileceği süredir.
      tavilyUnauthorized: 3600000,
    },
    // TMDB ve OMDb anahtarlarının kota/kullanım durumları tüm Vercel örnekleri arasında uygulama veritabanında paylaşılır.
    providerKeyState: {
      enabled: true,
      requireSharedDatabase: true,
      providers: {
        // Sıfır limit, yalnızca sayım yapılacağı ve yerel bir kota varsayılmayacağı anlamına gelir.
        tmdb: { maxRequestsPerMinutePerKey: 0, maxRequestsPerDayPerKey: 0 },
        // OMDb plan kotası hesaba göre değişebilir; gerçek sınır bilinmediğinden varsayılan olarak zorlanmaz.
        omdb: { maxRequestsPerMinutePerKey: 0, maxRequestsPerDayPerKey: 0 },
      },
    },
    // Bu ayar, query limits değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    queryLimits: {
      // Tavily sorgularında kullanılacak azami sonuç sayısıdır; tavily.maxResults ile uyumlu tutulmalıdır.
      tavilyMaxResults: 5,
      // FilmMap üzerinden alınabilecek azami konum kaydı sayısıdır.
      filmMapLocations: 100,
      // MetaTake üzerinden alınabilecek azami konum kaydı sayısıdır.
      metaTakeLocations: 100,
      // İlk Wikidata görsel taramasında alınacak azami görsel kaydı sayısıdır.
      wikidataInitialImages: 30,
      // Wikidata toplu sorgusunda bir seferde alınacak azami satır sayısıdır.
      wikidataBatchRows: 300,
    },

    // Harici kaynaklara gönderilen istemci kimliğidir; proje adresi ve iletişim bilgisi içermelidir.
    userAgent: "FilmKesifMotoru/1.0 (https://github.com/disfilm/film-proxy-test; contact:vefaeser@ornitonerenk.com)",
  },

  // Bu ayar, cache değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  cache: {
    // Kaynak/karar sonucunun önbellekte geçerli sayılacağı süredir (saniye).
    verdictTtlSeconds: 86400,
    // OMDb yanıtları için süreç belleği önbelleğinin süre ve kapasite ayarlarıdır.
    omdbMemory: { ttlMs: 5 * 60 * 1000, maxEntries: 100 },
    // Crawlora görsellerinin önbellekte tutulma süresidir.
    crawloraImages: { ttlMs: 6 * 60 * 60 * 1000 },
    // Görsel analiz örneklerinin önbellekte tutulma süresidir.
    visualSamples: { ttlSeconds: 6 * 60 * 60 },
    // Kullanıcı puan istatistiklerinin önbellek süresidir.
    userRatingStats: { ttlMs: 60 * 1000 },
    // Gemini istek/dakika yumuşak limit kontrolünün önbellek süresidir.
    geminiRpmSoftCheck: { ttlMs: 5000 },
    // LLM şablonlarının önbellekte tutulma süresidir.
    llmTemplate: { ttlMs: 60000 },

  },

  // Bu ayar, visual analysis değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  visualAnalysis: {
    // Görsel analizde Gemini model listesinin hangi merkezi ayardan okunacağını belirten referanstır; bu yol llm.gemini.modelChain ile eşleşmelidir.
    geminiModelChainSource: "llm.gemini.modelChain",
    // Groq görsel analizinde kullanılacak model kimliğidir; görsel girdi desteğini doğrulayın.
    groqVisionModel: "qwen/qwen3.8-27b",
    // Tek Groq görsel isteğine eklenecek azami görsel sayısıdır.
    groqImagesPerRequest: 3,
    // Bir film için analiz edilecek azami kare/görsel örneği sayısıdır.
    maxSamples: 20,
    // Tek bir görsel dosyası için izin verilen azami boyuttur (byte).
    maxImageBytes: 4 * 1024 * 1024,
    // Tek görsel analiz işi için tüm görsellerin toplam azami boyutudur (byte).
    maxTotalBytes: 8 * 1024 *  1024,
    // Bu ayar, minimum evidence samples değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    minimumEvidenceSamples: 8,
    // Analiz edilen örneklerin temsil etmesi gereken asgari kapsama oranıdır (0–1).
    minimumCoverage: 0.55,
    // Sayısal profil alanının kabulü için gereken asgari güven puanıdır (0–1).
    numericFieldConfidence: 0.55,
    // Üslup/tarz alanlarının kabulü için gereken asgari güven puanıdır (0–1).
    styleFieldConfidence: 0.6,
    // Görsel analiz ile metinsel kaynak arasındaki fark bu eşiği aşarsa çelişki kabul edilir.
    visualTextConflictDifference: 25,
    // Görsel analizde Gemini için izin verilen toplam deneme sayısıdır.
    geminiMaxAttempts: 18,
    // Görsel analiz Gemini işleminin tamamlanması için tanınan toplam süredir (milisaniye).
    geminiDeadlineMs: 160000,
    // Gemini görsel analiz yanıtında üretilebilecek azami token sayısıdır.
    geminiMaxOutputTokens: 2600,
    // Groq görsel analiz yanıtında üretilebilecek azami token sayısıdır.
    groqMaxOutputTokens: 2200,
  },

  // Altyazı kaynaklı alanların saklanma süresidir (gün).
  subtitles: {
    // Altyazı dosyasının geçerli analiz kaynağı sayılması için gereken asgari metin karakteri sayısıdır.
    minimumTextChars: 500,
    // Diyalog yoğunluğu yüzde hesabının referansıdır: film dakikası başına bu kadar altyazı karakteri %100 kabul edilir.
    charsPerMinuteAt100Percent: 1000,
    // İndirilecek/açılacak altyazı arşivinin izin verilen azami boyutudur (byte).
    archiveMaxBytes: 25 * 1024 * 1024,
    // Okunacak altyazı/metin dosyasının izin verilen azami boyutudur (byte).
    textMaxBytes: 20 * 1024 * 1024,
    // Altyazı/metin analizinde kabul edilen dosya uzantılarıdır; ayrıştırıcı desteği olmayan uzantı eklemeyin.
    supportedExtensions: [".srt", ".vtt", ".ass", ".ssa", ".txt"],
    // Altyazı sağlayıcılarının arama, giriş ve dosya işlemlerine özel zaman aşımı süreleridir (milisaniye).
    providerTimeouts: {
      // OpenSubtitles altyazı arama isteğinin zaman aşımı süresidir.
      openSubtitlesSearchMs: 15000,
      // OpenSubtitles giriş isteğinin zaman aşımı süresidir.
      openSubtitlesLoginMs: 10000,
      // OpenSubtitles indirme bağlantısı alma isteğinin zaman aşımı süresidir.
      openSubtitlesDownloadMs: 15000,
      // OpenSubtitles altyazı dosyası alma isteğinin zaman aşımı süresidir.
      openSubtitlesFileMs: 15000,
      // SubSource arama isteğinin zaman aşımı süresidir.
      subSourceSearchMs: 15000,
      // SubSource dosya alma isteğinin zaman aşımı süresidir.
      subSourceFileMs: 15000,
      // SubDL arama isteğinin zaman aşımı süresidir.
      subDlSearchMs: 15000,
      // SubDL dosya alma isteğinin zaman aşımı süresidir.
      subDlFileMs: 15000,
    },
  },

  // Bu ayar, retention değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  retention: {
    // Kaynak alanlarına ait verilerin saklanabileceği sürelerdir (gün); süre sonunda eski veriler yenilenebilir/temizlenebilir.
    // MDBList kaynak snapshot temizliğinde tek çalıştırmada silinecek azami satır sayısıdır.
    mdblistSnapshotCleanupBatchSize: 1000,
    fieldDays: {
      // MDBList kaynaklı alanların saklanma süresidir (gün).
      mdblist: 30,
      // TMDB kaynaklı alanların saklanma süresidir (gün).
      tmdb: 90,
      // LLM/AI kaynaklı alanların saklanma süresidir (gün).
      llm: 90,
      // OMDb kaynaklı alanların saklanma süresidir (gün).
      omdb: 7,
      // Wikidata kaynaklı alanların saklanma süresidir (gün).
      wikidata: 90,
      // Altyazı kaynaklı alanların saklanma süresidir (gün).
      subtitles: 90,
      // FilmMap kaynaklı alanların saklanma süresidir (gün).
      filmmap: 90,
      // MetaTake kaynaklı alanların saklanma süresidir (gün).
      metatake: 90,
      // Wikimedia Commons kaynaklı alanların saklanma süresidir (gün).
      commons: 90,
      // Tavily araştırma kaynaklı alanların saklanma süresidir (gün).
      tavily: 30,
      // Disfilm kullanıcı puanları için kısa süreli toplu puan yenileme süresidir.
      site: 30,
    },
    // Genel kaynak saklama süresini geçersiz kılan alan bazlı saklama süreleridir (gün).
    fieldOverridesDays: {
      // Yayın platformu bilgileri için özel saklama süresidir; daha sık değiştiği için genel süreden kısa tutulabilir.
      watch_providers: 3,
    },
  },

  // Bu ayar, limits değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  limits: {
    // Küçük resim/poster için kabul edilen azami dosya boyutudur (byte).
    thumbnailMaxBytes: 20 * 1024,
    // Bu ayar, pagination değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
    pagination: { defaultPageSize: 10, minPageSize: 10, maxPageSize: 100, pageSizeStep: 10 },
    // Filtrelerin backend tarafında uygulanacak başlangıç değerleridir; frontend ile tutarlı olmalıdır.
    filterDefaults: { minImdbVotes: 100 },
    // HTTP isteklerinin backend tarafından uygulanan güvenlik/boyut sınırlarıdır; istemci bu sınırları yükseltemez.
    request: {
      // Backend safety caps; frontend values cannot override these.
      // Tek HTTP isteğinin gövdesi için izin verilen azami byte boyutudur.
      maxBodyBytes: 20 * 1024 * 1024,
      // Tek toplu istekte işlenmesine izin verilen azami öğe sayısıdır.
      maxBatchItems: 100,
    },
  },

  // Admin CSV içe aktarımı: başlıklar yalnızca burada tanımlanan tam eşleşmelerle kabul edilir.
  // Alias listeleri fuzzy eşleştirme değildir; listedeki her değer ayrı ve birebir bir CSV başlığıdır.
  csvImport: {
    admin: {
      maxChunkRows: 10000,
      maxChunkBytes: 3500000,
      fields: [
        { key: "imdb_id", required: false, headers: ["Const", "imdb_id", "IMDb ID"], type: "text", description: "IMDb kimliği" },
        { key: "tmdb_id", required: false, headers: ["TMDB ID", "tmdb_id", "Tmdb Id"], type: "integer", description: "TMDB kimliği" },
        { key: "title_original", required: false, headers: ["Original Title", "title_original", "original_title"], type: "text", description: "Özgün film adı" },
        { key: "title_tr", required: false, headers: ["Title", "title_tr"], type: "text", description: "CSV başlığındaki yerelleştirilmiş film adı" },
        { key: "year", required: false, headers: ["Year", "year"], type: "integer", description: "Yapım yılı" },
        { key: "runtime", required: false, headers: ["Runtime", "Runtime (mins)", "Duration", "runtime"], type: "integer", description: "Dakika cinsinden süre" },
        { key: "imdb_rating", required: false, headers: ["Imdb Rating", "IMDb Rating", "imdb_rating"], type: "number", description: "IMDb puanı" },
        { key: "imdb_votes", required: false, headers: ["Num Votes", "imdb_votes"], type: "integer", description: "IMDb oy sayısı" },
        { key: "vote_average", target: "vote_average", source: "csv", required: false, headers: ["vote_average", "tmdb_rating"], type: "number", description: "TMDB puanı; tmdb_rating başlığı vote_average alanına dönüştürülür", converter: "number", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "vote_count", target: "vote_count", source: "csv", required: false, headers: ["vote_count", "tmdb_votes"], type: "integer", description: "TMDB oy sayısı; tmdb_votes başlığı vote_count alanına dönüştürülür", converter: "integer", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "genres", required: false, headers: ["Genres", "genres"], type: "list", description: "Türler" },
        { key: "directors", required: false, headers: ["Directors", "directors"], type: "list", description: "Yönetmen adları" },
        { key: "original_language", target: "original_language", source: "csv", required: false, headers: ["original_language"], type: "text", description: "Özgün dil kodu; movie_profiles.data_json.original_language alanına aktarılır", converter: "text", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "spoken_languages", target: "spoken_languages", source: "csv", required: false, headers: ["spoken_languages"], type: "list", description: "Konuşulan diller; virgülle ayrılır ve movie_profiles.data_json.spoken_languages alanına aktarılır", converter: "list", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "writers", target: "writers", source: "csv", required: false, headers: ["writers"], type: "list", description: "Senarist adları; virgülle ayrılır, adlar kimlik uydurulmadan kişi nesnesine dönüştürülür", converter: "list", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "cast_names", target: "cast", source: "csv", required: false, headers: ["cast_names", "cast"], type: "list", description: "Oyuncu adları; virgülle ayrılır, sıra korunur ve kimlik uydurulmadan kişi nesnesine dönüştürülür", converter: "list", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "overview", target: "overview", source: "csv", required: false, headers: ["overview"], type: "text", description: "Film özeti; movie_profiles.data_json.overview alanına aktarılır", converter: "text", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "keywords", target: "keywords", source: "csv", required: false, headers: ["keywords"], type: "list", description: "Anahtar kelimeler; virgülle ayrılır, taxonomy kimliği üretilmez", converter: "list", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "production_companies", target: "production_companies", source: "csv", required: false, headers: ["production_companies"], type: "list", description: "Yapım şirketleri; virgülle ayrılır ve dizi olarak saklanır", converter: "list", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "budget", target: "budget", source: "csv", required: false, headers: ["budget"], type: "number", description: "Bütçe; güvenli sayısal değer olarak saklanır", converter: "number", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "revenue", target: "revenue", source: "csv", required: false, headers: ["revenue"], type: "number", description: "Hasılat; güvenli sayısal değer olarak saklanır", converter: "number", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "adult", target: "adult", source: "csv", required: false, headers: ["adult"], type: "boolean", description: "Yalnızca tanınan açık boolean değerleri kabul edilir", converter: "boolean", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "poster_path", target: "poster_path", source: "csv", required: false, headers: ["poster_path"], type: "image_path", description: "Poster göreli yolu veya güvenli HTTPS görsel adresi", converter: "image_path", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
        { key: "backdrop_path", target: "backdrop_path", source: "csv", required: false, headers: ["backdrop_path"], type: "image_path", description: "Arka plan göreli yolu veya güvenli HTTPS görsel adresi", converter: "image_path", emptyPolicy: "preserve_existing", invalidPolicy: "preserve_existing" },
      ],
      // Bu alanlar global_movies.data_json içinde saklanır. movie_profiles ve kişi/taksonomi tablolarına
      // sahte kimlik üretmeden bağlanabilecek güvenilir eşleme bulunmadığından otomatik ID üretilmez.
      storage: "global_movies.data_json", // Ham aktarım alanlarının ilk güvenli deposu; kart oluşturulurken mevcut profile hedef alanlara taşınır.
      profileTarget: "movie_profiles.data_json",
      emptyValuePolicy: "preserve_existing",
      invalidValuePolicy: "preserve_existing",
      listDelimiter: ",",
      imagePathPolicy: "relative_path_or_https_url",
      remote: {
        maxFileBytes: 2147483648,
        maxRangeBytes: 4194304,
        maxRowsPerBatch: 200, // Uzak CSV Range parçası içindeki güvenli DB yazma grubu; hız ölçümünden sonra artırılabilir.
        leaseSeconds: 90, // Aynı Vercel isteğinin uzak CSV işini eşzamanlı işlemesini önleyen kilit süresi.
        requestTimeoutMs: 20000,
        maxRedirects: 4,
        requireVersionValidator: true,
        allowedProtocol: "https:",
        huggingFaceTokenEnv: "HF_TOKEN",
        huggingFaceRepository: "VefaEser/film-kesif-data",
      },
    },
  },

  // Bu ayar, integrations değerini belirler. Değeri değiştirirken ilgili frontend/backend kodunun aynı anahtarı nasıl kullandığını ve kabul ettiği biçimi kontrol edin.
  integrations: {
    // TMDB API temel adresidir; API sürümü değişirse endpoint yapısını da kontrol edin.
    tmdbBaseUrl: "https://api.themoviedb.org/3",
    // Groq OpenAI uyumlu API temel adresidir.
    groqBaseUrl: "https://api.groq.com/openai/v1",
    // Google Gemini Generative Language API temel adresidir.
    geminiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    // Crawlora film görseli uç noktasının temel adresidir.
    crawloraImagesUrl: "https://api.crawlora.net/api/v1/imdb/title/images",
    // MetaTake API temel adresidir.
    metatakeBaseUrl: "https://metatake.net/api/v1",
    // OpenSubtitles API temel adresidir.
    openSubtitlesBaseUrl: "https://api.opensubtitles.com/api/v1",
    // SubSource API temel adresidir.
    subSourceBaseUrl: "https://api.subsource.net/api/v1",
    // SubDL API temel adresidir.
    subDlBaseUrl: "https://api.subdl.com/api/v1",
    // SubDL dosya indirme sunucusunun temel adresidir.
    subDlDownloadBaseUrl: "https://dl.subdl.com",
    // Wikidata SPARQL sorgu servisinin adresidir.
    wikidataSparqlUrl: "https://query.wikidata.org/sparql",
  },
};

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

export { SETTINGS };
export default deepFreeze(SETTINGS);
