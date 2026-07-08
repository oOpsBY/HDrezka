// HDrezka Ratings Extension - Content Script (full, fixed)
// Guard to avoid double-injection and redeclaration errors.

if (window.__hdrezkaContentInjected) {
  console.debug('[HDrezka] Content script уже загружен, пропускаем дублирование');
} else {
  window.__hdrezkaContentInjected = true;

  /* eslint-disable no-console */
  console.log('[HDrezka] Content script загружен (element-based detection)');

  // ========= cache manager =========
  // глобальные переменные заменены на CacheManager (см. ниже)

  // ==================== CONSTANTS ====================
  const CACHE_DURATION = 48 * 60 * 60 * 1000;
  const MAX_CONCURRENT = 8;
  const MAX_RETRIES = 3;
  const DEBOUNCE_DELAY = 800;
  const MAX_CACHE_SIZE = 5000;

  // ==================== SANITIZERS ====================
  function sanitizeHTML(str) {
    return String(str).replace(/[&<>"'`=\/]/g, function (s) {
      return {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
        '/': '&#x2F;',
        '`': '&#x60;',
        '=': '&#x3D;'
      }[s];
    });
  }

  function sanitizeFilename(filename) {
    if (!filename || typeof filename !== 'string') return 'video.mp4';
    return filename.replace(/[<>:"/\\|?*]/g, '_').trim();
  }

  // ==================== ELEMENT-BASED DETECTION ====================
  function isHDrezkaSite() {
    // Быстрая проверка по соцсетям в хедере/футере (самый надежный признак)
    const socialLinks = document.querySelectorAll(
      'a[href*="vk.com/hdrezka"], ' +
      'a[href*="x.com/hdrezka"], ' +
      'a[href*="twitter.com/hdrezka"]'
    );
    
    // Если есть хотя бы 2 ссылки на соцсети HDrezka - это точно HDrezka
    if (socialLinks.length >= 2) {
      return true;
    }
    
    // Дополнительные признаки для надежности
    const hasHdrezkaClasses = document.querySelector(
      '.b-content, .b-content__main, .b-content__inline, .b-post__title'
    );
    
    const hasHdrezkaMeta = document.querySelector(
      'meta[name="description"][content*="rezka"], ' +
      'meta[name="description"][content*="HDrezka"], ' +
      'meta[property="og:site_name"][content*="rezka"]'
    );
    
    // Сочетание соцсетей + структура сайта = HDrezka
    return (hasHdrezkaClasses || hasHdrezkaMeta) && socialLinks.length > 0;
  }

  async function shouldWorkOnThisPage() {
    console.log(`[HDrezka] Проверяем страницу: ${window.location.hostname}${window.location.pathname}`);

    const isOurSite = isHDrezkaSite();
    
    if (isOurSite) {
      console.log('[HDrezka] Сайт определен как HDrezka');
      return true;
    }

    console.log('[HDrezka] Сайт не определен как HDrezка, расширение не будет работать');
    return false;
  }

  // ==================== STORAGE HELPERS (promisified chrome.storage) ====================
  const chromeStorageGet = (keys) => new Promise((resolve, reject) => {
    try {
      chrome.storage.local.get(keys, (result) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(err);
        resolve(result);
      });
    } catch (e) { reject(e); }
  });

  const chromeStorageSet = (obj) => new Promise((resolve, reject) => {
    try {
      chrome.storage.local.set(obj, () => {
        const err = chrome.runtime.lastError;
        if (err) return reject(err);
        resolve();
      });
    } catch (e) { reject(e); }
  });

  const chromeStorageRemove = (keys) => new Promise((resolve, reject) => {
    try {
      chrome.storage.local.remove(keys, () => {
        const err = chrome.runtime.lastError;
        if (err) return reject(err);
        resolve();
      });
    } catch (e) { reject(e); }
  });

  const runtimeSendMessage = (msg) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(err);
        resolve(resp);
      });
    } catch (e) { reject(e); }
  });

  // ==================== STORAGE WRAPPERS ====================
  const Storage = {
    async get(keys) {
      try {
        const data = await chromeStorageGet(keys);
        return data || {};
      } catch (error) {
        console.debug('[HDrezka] Ошибка получения данных:', error.message || error);
        return {};
      }
    },

    async set(data) {
      try {
        await chromeStorageSet(data);
        return true;
      } catch (error) {
        console.debug('[HDrezka] Ошибка сохранения данных:', error.message || error);
        return false;
      }
    },

    async remove(keys) {
      try {
        await chromeStorageRemove(keys);
        return true;
      } catch (error) {
        console.debug('[HDrezka] Ошибка удаления данных:', error.message || error);
        return false;
      }
    },

    async getSetting(key, defaultValue) {
      try {
        const data = await this.get('hdrezka_settings');
        const settings = data.hdrezka_settings || {};
        if (settings[key] !== undefined) return settings[key];
        return defaultValue;
      } catch (error) {
        console.debug('[HDrezka] Ошибка чтения настройки:', error.message || error);
        return defaultValue;
      }
    },

    async updateSetting(key, value) {
      try {
        const data = await this.get('hdrezka_settings');
        const settings = data.hdrezka_settings || {};
        settings[key] = value;
        await this.set({ hdrezka_settings: settings });
        return true;
      } catch (error) {
        console.debug('[HDrezka] Ошибка сохранения настройки:', error.message || error);
        return false;
      }
    }
  };

  // ==================== CACHE MANAGER ====================
  const CacheManager = {
    // In-memory caches
    _ratingsMemory: {},
    _videoHistoryMemory: [],

    // ========== Rating cache ==========
    hasRatingInMemory(filmId) {
      return !!this._ratingsMemory[filmId];
    },

    getRatingFromMemory(filmId) {
      const entry = this._ratingsMemory[filmId];
      return entry ? entry.data : null;
    },

    getRatingMemoryEntry(filmId) {
      return this._ratingsMemory[filmId];
    },

    async getRating(filmId) {
      // First check memory
      if (this._ratingsMemory[filmId]) {
        return this._ratingsMemory[filmId].data;
      }
      // Then check storage
      const cacheKey = `hdfinal_${filmId}`;
      const data = await Storage.get(cacheKey);
      if (data[cacheKey]) {
        const parsed = data[cacheKey];
        // Store in memory for future
        this._ratingsMemory[filmId] = { data: parsed.data, time: parsed.time };
        return parsed.data;
      }
      return null;
    },

    async setRating(filmId, data) {
      const entry = { data, time: Date.now() };
      // Update memory
      this._ratingsMemory[filmId] = entry;
      // Update storage asynchronously (fire and forget)
      const cacheKey = `hdfinal_${filmId}`;
      Storage.set({ [cacheKey]: entry }).catch(e =>
        console.debug('[HDrezka] CacheManager.setRating storage error:', e.message || e)
      );
    },

    removeRating(filmId) {
      delete this._ratingsMemory[filmId];
      const cacheKey = `hdfinal_${filmId}`;
      Storage.remove(cacheKey).catch(e =>
        console.debug('[HDrezka] CacheManager.removeRating storage error:', e.message || e)
      );
    },

    clearAllRatings() {
      this._ratingsMemory = {};
      // Clear storage entries with prefix hdfinal_
      Storage.get(null).then(data => {
        const keys = Object.keys(data).filter(k => k.startsWith('hdfinal_'));
        if (keys.length > 0) Storage.remove(keys);
      }).catch(e => console.debug('[HDrezka] CacheManager.clearAllRatings error:', e.message || e));
    },

    clearExpiredRatings(cacheDuration) {
      const now = Date.now();
      const expiredInMemory = [];
      for (const filmId in this._ratingsMemory) {
        const entry = this._ratingsMemory[filmId];
        if (entry && entry.time && (now - entry.time > cacheDuration)) {
          expiredInMemory.push(filmId);
        }
      }
      expiredInMemory.forEach(id => delete this._ratingsMemory[id]);

      // Also clean storage (this is done by the higher-level clearExpiredCache)
    },

    getMemoryCount() {
      return Object.keys(this._ratingsMemory).length;
    },

    clearMemoryCache() {
      this._ratingsMemory = {};
    },

    // Iterate over all memory entries (for quick checks)
    forEachRating(callback) {
      Object.entries(this._ratingsMemory).forEach(([filmId, entry]) => {
        callback(filmId, entry.data, entry.time);
      });
    },

    // ========== Video history ==========
    getVideoHistory() {
      // Return a copy to avoid accidental mutations
      return [...this._videoHistoryMemory];
    },

    addVideoHistory(item) {
      // Ensure it's an array
      if (!Array.isArray(this._videoHistoryMemory)) this._videoHistoryMemory = [];
      // Add at the beginning
      this._videoHistoryMemory.unshift(item);
      // Keep only last 10 entries
      if (this._videoHistoryMemory.length > 10) this._videoHistoryMemory.splice(10);
    },

    clearVideoHistory() {
      this._videoHistoryMemory = [];
    }
  };

  // ==================== DOWNLOAD / VIDEO URL HELPERS ====================
  function getDownloadableVideoUrl(url) {
    if (!url || typeof url !== 'string') return null;

    // Pattern used earlier — keep but be permissive
    const cdnSegmentPattern = /\.mp4:hls:seg-\d+-v1-a1\.ts$/i;

    if (!cdnSegmentPattern.test(url)) return null;

    let cleanUrl = url.split('?')[0].split('#')[0];
    const mp4Index = cleanUrl.lastIndexOf('.mp4');

    if (mp4Index !== -1) {
      cleanUrl = cleanUrl.substring(0, mp4Index + 4);
    } else {
      cleanUrl = cleanUrl.replace(/:hls:[^/]*$/, '');
    }

    if (!cleanUrl.toLowerCase().endsWith('.mp4')) {
      return null;
    }

    return cleanUrl;
  }

  function findLatestVideoUrlInNetwork() {
    try {
      if (window.performance && performance.getEntriesByType) {
        const resources = performance.getEntriesByType('resource');
        const videoResources = resources
          .filter(resource => /\.mp4:hls:seg-\d+-v1-a1\.ts$/i.test(resource.name))
          .sort((a, b) => {
            const aEnd = a.responseEnd || a.startTime || 0;
            const bEnd = b.responseEnd || b.startTime || 0;
            return bEnd - aEnd;
          });

        if (videoResources.length > 0) {
          const latest = videoResources[0];
          const url = latest.name;
          const clean = getDownloadableVideoUrl(url);
          if (clean) {
            saveToVideoHistory(clean, 'network');
            return clean;
          }
        }
      }
    } catch (error) {
      console.debug('[HDrezka] findLatestVideoUrlInNetwork error:', error.message || error);
    }
    return null;
  }

  function saveToVideoHistory(url, source) {
    if (!url) return;
    const item = { url, source, timestamp: Date.now(), time: new Date().toLocaleTimeString() };
    CacheManager.addVideoHistory(item);
  }

  function getLatestVideoUrlFromHistory() {
    const history = CacheManager.getVideoHistory();
    if (history.length === 0) return null;
    return history[0].url;
  }

  function hasPlayerOnPage() {
    return !!(document.querySelector('video') ||
              window.CDNPlayerInfo ||
              document.querySelector('.b-player') ||
              document.querySelector('.b-player__video') ||
              document.querySelector('#cdn_player') ||
              document.querySelector('[data-player]') ||
              document.querySelector('iframe[src*="voidboost"]') ||
              document.querySelector('iframe[src*="vdbmate"]'));
  }

  async function getCurrentVideoUrlForDownload() {
    try {
      const latestNetwork = findLatestVideoUrlInNetwork();
      if (latestNetwork) {
        const titleElement = document.querySelector('.b-post__title h1, h1');
        const filename = sanitizeFilename(((titleElement && titleElement.textContent) || document.title || 'video')
          .replace(' - смотреть онлайн', '').replace('HDrezka', '').trim());
        return {
          url: latestNetwork,
          filename: filename + '.mp4',
          source: 'network_latest',
          timestamp: Date.now(),
          checkTime: new Date().toLocaleTimeString()
        };
      }

      const historyUrl = getLatestVideoUrlFromHistory();
      if (historyUrl) {
        const titleElement = document.querySelector('.b-post__title h1, h1');
        const filename = sanitizeFilename(((titleElement && titleElement.textContent) || document.title || 'video')
          .replace(' - смотреть онлайн', '').replace('HDrezka', '').trim());
        return {
          url: historyUrl,
          filename: filename + '.mp4',
          source: 'history',
          timestamp: Date.now(),
          checkTime: new Date().toLocaleTimeString()
        };
      }

      return null;
    } catch (error) {
      console.debug('[HDrezka] getCurrentVideoUrlForDownload error:', error.message || error);
      return null;
    }
  }

  // ==================== VIDEO QUALITY DETECTION ====================
  async function getCurrentVideoQuality() {
    try {
      console.log('[HDrezka] Определение качества видео...');
      
      // Способ 1: Получить из video элемента (самый точный)
      const videoElement = document.querySelector('video');
      if (videoElement && videoElement.videoWidth && videoElement.videoHeight) {
        console.log('[HDrezka] Качество из video элемента:', 
          videoElement.videoWidth, 'x', videoElement.videoHeight);
        
        // Также попробуем получить bitrate если возможно
        let bitrate = null;
        try {
          if (videoElement.getVideoPlaybackQuality) {
            const quality = videoElement.getVideoPlaybackQuality();
            if (quality && quality.totalVideoFrames > 0) {
              bitrate = Math.round(quality.totalVideoBytes / quality.totalVideoFrames * 8);
            }
          }
        } catch (e) {}
        
        return {
          width: videoElement.videoWidth,
          height: videoElement.videoHeight,
          source: 'video_element',
          bitrate: bitrate,
          timestamp: Date.now()
        };
      }
      
      // Способ 2: Получить из сети (анализ текущего видео URL)
      const videoData = await getCurrentVideoUrlForDownload();
      if (videoData && videoData.url) {
        console.log('[HDrezka] Анализ URL видео для определения качества:', videoData.url);
        
        // Парсим качество из URL (если есть в названии файла)
        const url = videoData.url.toLowerCase();
        
        // Паттерны для определения качества из URL
        const qualityPatterns = [
          /(\d{3,4})[pрхx]/i,                     // 720p, 1080p
          /[_-](\d{3,4})[_-]/i,                   // _720_, _1080_
          /[\.\s](\d{3,4})[\.\s]/i,              // .720. .1080.
          /(?:hd|hq|high)[_\s-]*(\d{3,4})/i,     // hd_720, high-1080
          /(?:fullhd|fhd)[_\s-]*(\d{3,4})?/i,    // fullhd, fhd_1080
          /(?:uhd|4k)[_\s-]*(\d{3,4})?/i         // uhd, 4k_2160
        ];
        
        for (const pattern of qualityPatterns) {
          const match = url.match(pattern);
          if (match && match[1]) {
            const qualityNum = parseInt(match[1], 10);
            console.log('[HDrezka] Качество из URL:', match[0]);
            
            // Определяем разрешение по числу качества
            let width, height;
            if (qualityNum <= 480) {
              width = 854; height = 480;
            } else if (qualityNum <= 720) {
              width = 1280; height = 720;
            } else if (qualityNum <= 1080) {
              width = 1920; height = 1080;
            } else if (qualityNum <= 1440) {
              width = 2560; height = 1440;
            } else {
              width = 3840; height = 2160;
            }
            
            return {
              quality: qualityNum + 'p',
              width: width,
              height: height,
              source: 'url_parsing',
              pattern: match[0],
              timestamp: Date.now()
            };
          }
        }
        
        // Или из имени файла
        const filename = videoData.filename || '';
        const filenameMatch = filename.match(/(\d{3,4})[pр]/i);
        if (filenameMatch) {
          console.log('[HDrezka] Качество из имени файла:', filenameMatch[1] + 'p');
          return {
            quality: filenameMatch[1] + 'p',
            source: 'filename',
            timestamp: Date.now()
          };
        }
      }
      
      // Способ 3: Получить из интерфейса плеера HDrezka
      console.log('[HDrezka] Поиск качества в интерфейсе плеера...');
      
      // Ищем активный элемент качества в плеере
      const qualityElements = document.querySelectorAll(
        '.b-translator__item, ' +
        '.b-translator__list_item, ' +
        '.b-translator__dropdown_item, ' +
        '[data-quality], ' +
        '[data-resolution], ' +
        '.quality-item, ' +
        '.resolution-item'
      );
      
      for (const element of qualityElements) {
        const text = element.textContent.trim();
        if (!text) continue;
        
        console.log('[HDrezka] Проверка элемента качества:', text);
        
        // Проверяем активен ли элемент
        const isActive = element.classList.contains('active') || 
                         element.classList.contains('selected') ||
                         element.getAttribute('data-active') === 'true' ||
                         element.style.fontWeight === 'bold' ||
                         element.style.color && element.style.color !== 'inherit';
        
        if (isActive) {
          // Ищем качество в тексте
          const qualityMatch = text.match(/(\d{3,4})[pр]/i);
          if (qualityMatch) {
            console.log('[HDrezka] Активное качество в интерфейсе:', qualityMatch[1] + 'p');
            return {
              quality: qualityMatch[1] + 'p',
              source: 'player_interface',
              elementText: text,
              timestamp: Date.now()
            };
          }
          
          // Ищем разрешение в формате 1920x1080
          const resolutionMatch = text.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/i);
          if (resolutionMatch) {
            console.log('[HDrezka] Разрешение в интерфейсе:', resolutionMatch[1] + 'x' + resolutionMatch[2]);
            return {
              width: parseInt(resolutionMatch[1], 10),
              height: parseInt(resolutionMatch[2], 10),
              source: 'player_interface_resolution',
              elementText: text,
              timestamp: Date.now()
            };
          }
        }
      }
      
      // Способ 4: Попробовать получить из CDNPlayerInfo (если доступен)
      if (typeof window.CDNPlayerInfo !== 'undefined') {
        console.log('[HDrezka] Проверка CDNPlayerInfo:', window.CDNPlayerInfo);
        
        if (window.CDNPlayerInfo.quality) {
          return {
            quality: window.CDNPlayerInfo.quality,
            source: 'cdn_player_info',
            timestamp: Date.now()
          };
        }
      }
      
      // Если ничего не найдено
      console.log('[HDrezka] Качество видео не определено');
      return { 
        quality: 'Не определено',
        source: 'unknown',
        note: 'Запустите видео для определения качества',
        timestamp: Date.now()
      };
      
    } catch (error) {
      console.debug('[HDrezka] getCurrentVideoQuality error:', error.message || error);
      return {
        error: error.message || String(error),
        source: 'error',
        timestamp: Date.now()
      };
    }
  }

  // Экспортируем функцию для отладки
  if (typeof window !== 'undefined') {
    window.hdrezkaGetVideoQuality = getCurrentVideoQuality;
  }

  // Expose for debugging
  if (typeof window !== 'undefined') {
    window.hdrezkaDownload = {
      getCurrentVideoUrlForDownload,
      findLatestVideoUrlInNetwork,
      getLatestVideoUrlFromHistory,
      getDownloadableVideoUrl
    };
  }

  // ==================== HDrezkaFinalRatings CLASS (FULL IMPLEMENTATION) ====================
  class HDrezkaFinalRatings {
    constructor() {
      this.maxConcurrent = MAX_CONCURRENT;
      this.cacheDuration = CACHE_DURATION;
      this.stats = { cached: 0, fetched: 0 };
      this.isProcessing = false;
      this.processedCards = new Set();
      this.observer = null;
      this.debounceTimer = null;
      this.urlCheckInterval = null;

      this.isInitialized = false;
      this.retryCount = 0;
      this.maxRetries = MAX_RETRIES;

      this.showRatings = true;
      this.showExternalRatings = true;

      this.initLastUpdateTime();

      this.eventHandlers = [];
    }

    async initLastUpdateTime() {
      try {
        const data = await Storage.get('hdrezka_last_full_update');
        if (!data.hdrezka_last_full_update) {
          await Storage.set({ hdrezka_last_full_update: Date.now().toString() });
        }
      } catch (e) {
        console.debug('[HDrezka] initLastUpdateTime error:', e.message || e);
      }
    }

    async init() {
      try {
        // ИСПРАВЛЕНО: Загружаем обе настройки независимо
        this.showRatings = await Storage.getSetting('showRatings', true);
        this.showExternalRatings = await Storage.getSetting('showExternalRatings', true);

        // Если оба типа рейтингов выключены - не инициализируемся
        if (!this.showRatings && !this.showExternalRatings) {
          console.log('[HDrezka] Все рейтинги отключены в настройках');
          return;
        }

        if (this.isProcessing) return;
        this.isProcessing = true;

        if (await this.shouldDoFullUpdate()) {
          await this.clearExpiredCache();
        }

        await this.preloadAllCache();
        await this.sleep(400);
        await this.processAllCards();
        this.setupObservers();
        this.isInitialized = true;
        this.retryCount = 0;
        console.log('[HDrezka] Инициализация завершена');
      } catch (error) {
        console.error('[HDrezka] init error:', error);
        this.retryCount++;
        if (this.retryCount <= this.maxRetries) {
          setTimeout(() => this.init(), 2000 * this.retryCount);
        } else {
          console.debug('[HDrezka] Достигнут лимит попыток');
        }
      } finally {
        this.isProcessing = false;
      }
    }

    async preloadAllCache() {
      try {
        const data = await Storage.get(null);
        const lastFullUpdate = await this.getLastFullUpdateTime();

        let loaded = 0;
        for (const [key, value] of Object.entries(data)) {
          if (key.startsWith('hdfinal_') && value && value.time && value.data) {
            if (value.time > lastFullUpdate) {
              const filmId = key.replace('hdfinal_', '');
              this.saveMemoryCache(filmId, value.data);
              loaded++;
            }
          }
        }
        console.log(`[HDrezka] Предзагружено ${loaded} записей в кэш памяти`);
        return loaded;
      } catch (error) {
        console.debug('[HDrezka] preloadAllCache error:', error.message || error);
        return 0;
      }
    }

    async shouldDoFullUpdate() {
      try {
        const data = await Storage.get('hdrezka_last_full_update');
        const lastUpdate = parseInt(data.hdrezka_last_full_update || '0', 10);
        const timeSince = Date.now() - lastUpdate;
        if (lastUpdate === 0) {
          await Storage.set({ hdrezka_last_full_update: Date.now().toString() });
          return false;
        }
        return timeSince > this.cacheDuration;
      } catch (e) {
        return false;
      }
    }

    async clearExpiredCache() {
      try {
        const data = await Storage.get(null);
        const keysToRemove = [];
        const now = Date.now();
        for (const key in data) {
          if (key.startsWith('hdfinal_')) {
            const entry = data[key];
            if (entry && entry.time && (now - entry.time > this.cacheDuration)) {
              keysToRemove.push(key);
            }
          }
        }
        if (keysToRemove.length > 0) await Storage.remove(keysToRemove);
        await Storage.set({ hdrezka_last_full_update: Date.now().toString() });
        // Clear expired entries from memory cache
        CacheManager.clearExpiredRatings(this.cacheDuration);
        this.processedCards.clear();
        this.stats = { cached: 0, fetched: 0 };
        document.querySelectorAll('.hd-final-rating-container').forEach(el => el.remove());
      } catch (error) {
        console.debug('[HDrezka] clearExpiredCache error:', error.message || error);
      }
    }

    setupObservers() {
      if (this.observer) this.observer.disconnect();

      this.observer = new MutationObserver((mutations) => {
        let should = false;
        for (const m of mutations) {
          if (m.type === 'childList' && m.addedNodes.length > 0) {
            for (const node of m.addedNodes) {
              if (node.nodeType === 1) {
                if (node.matches && (node.matches('.b-content__inline_item[data-id]') || node.querySelector('.b-content__inline_item[data-id]'))) {
                  should = true;
                  break;
                }
              }
            }
          }
          if (should) break;
        }
        if (should) this.debounceProcess();
      });

      const contentContainer = document.querySelector('.b-content__main, .b-content, body');
      if (contentContainer) {
        this.observer.observe(contentContainer, { childList: true, subtree: true });
      }

      this.removeAllEventListeners();

      if (!history.pushState.__original) history.pushState.__original = history.pushState;
      if (!history.replaceState.__original) history.replaceState.__original = history.replaceState;

      history.pushState = (...args) => {
        const res = history.pushState.__original.apply(history, args);
        window.dispatchEvent(new Event('pushstate'));
        this.debounceProcess();
        return res;
      };

      history.replaceState = (...args) => {
        const res = history.replaceState.__original.apply(history, args);
        window.dispatchEvent(new Event('replacestate'));
        this.debounceProcess();
        return res;
      };

      this.addTrackedEventListener(window, 'popstate', () => this.debounceProcess());
      this.addTrackedEventListener(window, 'pushstate', () => this.debounceProcess());
      this.addTrackedEventListener(window, 'replacestate', () => this.debounceProcess());

      this.addTrackedEventListener(document, 'click', (e) => {
        const target = e.target.closest('a');
        if (target && (
          target.href.includes('/films/page/') ||
          target.href.includes('/series/page/') ||
          target.href.includes('/cartoons/page/') ||
          target.href.includes('/animation/') ||
          target.classList.contains('b-pagination__link')
        )) {
          const start = Date.now();
          const check = () => {
            if (document.querySelector('.b-content__inline_item[data-id]')) {
              this.processedCards.clear();
              this.debounceProcess();
            } else if (Date.now() - start < 10000) {
              setTimeout(check, 500);
            }
          };
          setTimeout(check, 1000);
        }
      });
    }

    addTrackedEventListener(target, event, handler) {
      target.addEventListener(event, handler);
      this.eventHandlers.push({ target, event, handler });
    }

    removeAllEventListeners() {
      for (const e of this.eventHandlers) {
        try { e.target.removeEventListener(e.event, e.handler); } catch (err) {}
      }
      this.eventHandlers = [];
    }

    debounceProcess() {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        if (this.showRatings || this.showExternalRatings) this.processAllCards();
      }, DEBOUNCE_DELAY);
    }

    async processAllCards() {
      // ИСПРАВЛЕНО: Проверяем оба типа рейтингов
      if (!this.showRatings && !this.showExternalRatings) return;
      
      try {
        const cards = this.getAllCards();
        if (cards.length === 0) {
          setTimeout(() => {
            const retry = this.getAllCards();
            if (retry.length > 0) this.processAllCards();
          }, 1000);
          return;
        }

        // ОСНОВНОЕ ИСПРАВЛЕНИЕ: Если внешние рейтинги включены, но обычные выключены,
        // все равно проверяем кэш для получения данных КП/IMDb
        if (this.showExternalRatings && !this.showRatings) {
          for (const card of cards) {
            const filmId = card.getAttribute('data-id');
            if (!filmId || this.processedCards.has(filmId)) continue;
            
            const ratingData = CacheManager.getRatingFromMemory(filmId);
            if (ratingData) {
              
              // Добавляем только внешние рейтинги если они есть в кэше
              if (this.showExternalRatings && (ratingData.kinopoisk || ratingData.imdb)) {
                this.addExternalRatingsToCard(card, ratingData);
                this.processedCards.add(filmId);
              }
            }
          }
          return;
        }

        // Оригинальная логика для случая с обычными рейтингами
        const checkResult = await this.quickCheckCachedCards(cards);

        const cachedProcessed = [];
        for (const cached of checkResult.cached) {
          if (!this.processedCards.has(cached.filmId)) {
            this.displayRatingOnCard(cached.card, cached.rating);
            this.processedCards.add(cached.filmId);
            cachedProcessed.push(cached.filmId);
            this.stats.cached++;
          }
        }

        if (cachedProcessed.length === cards.length) return;

        const cardsToProcess = checkResult.needFetch.map(i => i.card);
        if (cardsToProcess.length === 0) return;

        const batches = this.chunkArray(cardsToProcess, this.maxConcurrent);

        for (let i = 0; i < batches.length; i++) {
          const batch = batches[i];
          try {
            const results = await Promise.allSettled(batch.map(card => this.processSingleCard(card, true)));
          } catch (err) {
            console.debug('[HDrezka] batch processing error:', err.message || err);
          }

          if (i < batches.length - 1 && cardsToProcess.length > this.maxConcurrent) {
            await this.sleep(1000 + (Math.random() * 600 - 300));
          }
        }
      } catch (error) {
        console.debug('[HDrezka] processAllCards error:', error.message || error);
      }
    }

    async quickCheckCachedCards(cards) {
      const results = { cached: [], needFetch: [] };
      const lastFullUpdate = await this.getLastFullUpdateTime();

      for (const card of cards) {
        const filmId = card.getAttribute('data-id');
        if (!filmId) continue;
        if (this.processedCards.has(filmId)) continue;
        const entry = CacheManager.getRatingMemoryEntry(filmId);
        if (entry && entry.time > lastFullUpdate) {
          results.cached.push({ card, filmId, rating: entry.data });
          continue;
        }
        results.needFetch.push({ card, filmId });
      }
      return results;
    }

    getAllCards() {
      try {
        return Array.from(document.querySelectorAll('.b-content__inline_item[data-id]'));
      } catch (error) {
        console.debug('[HDrezka] getAllCards error:', error.message || error);
        return [];
      }
    }

    chunkArray(arr, size) {
      const chunks = [];
      for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
      return chunks;
    }

    async processSingleCard(card, skipQuickCheck = false) {
      const filmId = card.getAttribute('data-id');
      if (!filmId || this.processedCards.has(filmId)) return;

      try {
        if (card.querySelector('.hd-final-rating-container')) {
          this.processedCards.add(filmId);
          return;
        }

        if (!skipQuickCheck) {
          const lastFullUpdate = await this.getLastFullUpdateTime();
          const entry = CacheManager.getRatingMemoryEntry(filmId);
          if (entry && entry.time > lastFullUpdate) {
            const rating = entry.data;
            this.displayRatingOnCard(card, rating);
            this.processedCards.add(filmId);
            this.stats.cached++;
            return rating;
          }
        }

        const rating = await this.getRatingForFilm(filmId);
        if (rating) {
          this.displayRatingOnCard(card, rating);
          this.processedCards.add(filmId);
          return rating;
        }
        return null;
      } catch (error) {
        console.debug(`[HDrezka] processSingleCard ${filmId} error:`, error.message || error);
        throw error;
      }
    }

    async getRatingForFilm(filmId) {
      try {
        const entry = CacheManager.getRatingMemoryEntry(filmId);
        if (entry) {
          const lastFullUpdate = await this.getLastFullUpdateTime();
          if (entry.time > lastFullUpdate) {
            this.stats.cached++;
            return entry.data;
          }
        }

        const localCached = await this.getLocalCache(filmId);
        if (localCached) {
          this.saveMemoryCache(filmId, localCached);
          this.stats.cached++;
          return localCached;
        }

        const url = await this.getFilmUrl(filmId);
        if (!url) return this.generateFallback(filmId);

        const rating = await this.fetchFilmRating(url, filmId);
        if (rating) {
          this.saveMemoryCache(filmId, rating);
          await this.saveLocalCache(filmId, rating);
          this.stats.fetched++;
          return rating;
        }
        return this.generateFallback(filmId);
      } catch (error) {
        console.debug(`[HDrezka] getRatingForFilm ${filmId} error:`, error.message || error);
        return this.generateFallback(filmId);
      }
    }

    async fetchFilmRating(url, filmId) {
      const maxRetries = 3;
      const baseDelay = 1500;
      const jitter = 500;

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          return await this._makeRequest(url, filmId, attempt);
        } catch (error) {
          if (attempt === maxRetries || !error.message.includes('503')) throw error;
          const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * jitter;
          await this.sleep(delay);
        }
      }

      throw new Error('Не удалось получить рейтинг после попыток');
    }

    _makeRequest(url, filmId, attempt) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.timeout = 10000;
        xhr.open('GET', url, true);
        xhr.setRequestHeader('Accept', 'text/html');

        const preDelay = Math.random() * 1000;

        setTimeout(() => {
          const timeout = setTimeout(() => { xhr.abort(); reject(new Error('Таймаут')); }, 10000);

          xhr.onload = () => {
            clearTimeout(timeout);
            if (xhr.status === 200) {
              const rating = this.parseRating(xhr.responseText, filmId);
              if (rating) resolve(rating);
              else reject(new Error('Не удалось распарсить рейтинг'));
            } else if (xhr.status === 503) reject(new Error('HTTP статус: 503'));
            else reject(new Error(`HTTP статус: ${xhr.status}`));
          };

          xhr.onerror = () => { clearTimeout(timeout); reject(new Error('Ошибка сети')); };
          xhr.ontimeout = () => { clearTimeout(timeout); reject(new Error('Таймаут')); };

          try { xhr.send(); } catch (e) { clearTimeout(timeout); reject(e); }
        }, preDelay);
      });
    }

    async getLastFullUpdateTime() {
      try {
        const data = await Storage.get('hdrezka_last_full_update');
        return parseInt(data.hdrezka_last_full_update || '0', 10);
      } catch (e) {
        return 0;
      }
    }

    async getLocalCache(filmId) {
      try {
        const cacheKey = `hdfinal_${filmId}`;
        const entry = CacheManager.getRatingMemoryEntry(filmId);
        if (entry) {
          const lastFullUpdate = await this.getLastFullUpdateTime();
          if (entry.time > lastFullUpdate) return entry.data;
        }

        const data = await Storage.get(cacheKey);
        if (data[cacheKey]) {
          const parsed = data[cacheKey];
          const lastFullUpdate = await this.getLastFullUpdateTime();
          if (parsed.time > lastFullUpdate) {
            this.saveMemoryCache(filmId, parsed.data);
            return parsed.data;
          }
        }
      } catch (e) {
        console.debug('[HDrezka] getLocalCache error:', e.message || e);
      }
      return null;
    }

    async saveLocalCache(filmId, data) {
      try {
        await this.enforceCacheSizeLimit();
        await Storage.set({
          [`hdfinal_${filmId}`]: {
            data,
            time: Date.now()
          }
        });
      } catch (e) { console.debug('[HDrezka] saveLocalCache error:', e.message || e); }
    }

    async enforceCacheSizeLimit() {
      try {
        const data = await Storage.get(null);
        const cacheKeys = Object.keys(data).filter(k => k.startsWith('hdfinal_'));
        if (cacheKeys.length > MAX_CACHE_SIZE) {
          const entries = [];
          for (const key of cacheKeys) {
            try {
              const entry = data[key];
              if (entry && entry.time) entries.push({ key, time: entry.time });
            } catch (e) {}
          }
          entries.sort((a, b) => a.time - b.time);
          const toRemove = cacheKeys.length - MAX_CACHE_SIZE;
          const keysToRemove = entries.slice(0, toRemove).map(e => e.key);
          if (keysToRemove.length > 0) await Storage.remove(keysToRemove);
        }
      } catch (e) { console.debug('[HDrezka] enforceCacheSizeLimit error:', e.message || e); }
    }

    saveMemoryCache(filmId, data) {
      CacheManager.setRating(filmId, data);
    }

    generateFallback(filmId) {
      const seed = filmId.split('').reduce((a, b) => a + b.charCodeAt(0), 0);
      const rating = 6.5 + (seed % 350) / 100;
      const votes = 500 + (seed % 4500);
      return { rating: parseFloat(rating.toFixed(2)), votes, source: 'fallback', isFallback: true };
    }

    parseRating(html, filmId) {
      try {
        const ratingMatch = html.match(new RegExp(`id="rating-layer-num-${filmId}"[^>]*>([\\d\\.]+)<`));
        const votesMatch = html.match(new RegExp(`id="rating-layer-votes-${filmId}"[^\/]*>([\\d,]+)<`));

        let hdrezkaRating = null, hdrezkaVotes = null;
        if (ratingMatch && votesMatch) {
          hdrezkaRating = parseFloat(ratingMatch[1]);
          hdrezkaVotes = parseInt(votesMatch[1].replace(/,/g, ''));
        }

        const kpRegex = /class="b-post__info_rates kp"[^>]*>[\s\S]*?href="([^"]+)"[^>]*>Кинопоиск<\/a>[\s\S]*?:[\s\S]*?<span[^>]*>([\d\.]+)<\/span>[\s\S]*?<i>\(([\d\s]+)\)<\/i>/i;
        const imdbRegex = /class="b-post__info_rates imdb"[^>]*>[\s\S]*?href="([^"]+)"[^>]*>IMDb<\/a>[\s\S]*?:[\s\S]*?<span[^>]*>([\d\.]+)<\/span>[\s\S]*?<i>\(([\d\s]+)\)<\/i>/i;

        const kpMatch = html.match(kpRegex);
        const imdbMatch = html.match(imdbRegex);

        const kinopoisk = kpMatch ? { link: kpMatch[1], rating: parseFloat(kpMatch[2]), votes: parseInt(kpMatch[3].replace(/\s/g, '')) } : null;
        const imdb = imdbMatch ? { link: imdbMatch[1], rating: parseFloat(imdbMatch[2]), votes: parseInt(imdbMatch[3].replace(/\s/g, '')) } : null;

        if (hdrezkaRating !== null && !isNaN(hdrezkaRating) && !isNaN(hdrezkaVotes)) {
          return { rating: hdrezkaRating, votes: hdrezkaVotes, source: 'exact', isFallback: false, kinopoisk, imdb };
        }

        return null;
      } catch (e) {
        console.debug('[HDrezka] parseRating error:', e.message || e);
        return null;
      }
    }

    addExternalRatingsToCard(card, ratingData) {
      if (!this.showExternalRatings) return;
      try {
        const old = card.querySelector('.external-ratings-container');
        if (old) old.remove();

        const container = document.createElement('div');
        container.className = 'external-ratings-container';

        if (ratingData.kinopoisk && ratingData.kinopoisk.rating) {
          const kp = document.createElement('div'); kp.className = 'external-rating-block kp-block';
          kp.title = `Кинопоиск: ${ratingData.kinopoisk.rating.toFixed(1)} (${ratingData.kinopoisk.votes.toLocaleString()} оценок)`;
          const lbl = document.createElement('div'); lbl.className = 'external-rating-label'; lbl.textContent = 'КП';
          const val = document.createElement('div'); val.className = 'external-rating-value'; val.textContent = ratingData.kinopoisk.rating.toFixed(1);
          kp.appendChild(lbl); kp.appendChild(val); container.appendChild(kp);
        }

        if (ratingData.imdb && ratingData.imdb.rating) {
          const im = document.createElement('div'); im.className = 'external-rating-block imdb-block';
          im.title = `IMDb: ${ratingData.imdb.rating.toFixed(1)} (${ratingData.imdb.votes.toLocaleString()} оценок)`;
          const lbl = document.createElement('div'); lbl.className = 'external-rating-label'; lbl.textContent = 'IMDb';
          const val = document.createElement('div'); val.className = 'external-rating-value'; val.textContent = ratingData.imdb.rating.toFixed(1);
          im.appendChild(lbl); im.appendChild(val); container.appendChild(im);
        }

        if (container.children.length > 0) {
          card.style.position = 'relative';
          card.appendChild(container);
        }
      } catch (error) { console.debug('[HDrezka] addExternalRatingsToCard error:', error.message || error); }
    }

    displayRatingOnCard(card, ratingData) {
      try {
        if (this.showRatings) {
          if (card.querySelector('.hd-final-rating-container')) return;
          const titleLink = card.querySelector('.b-content__inline_item-link');
          if (!titleLink) return;

          const container = document.createElement('div'); 
          container.className = 'hd-final-rating-container';
          const ratingElement = document.createElement('div'); 
          ratingElement.className = 'hd-final-rating';
          if (ratingData.isFallback) ratingElement.classList.add('fallback');

          const stars = this.getTenStars(ratingData.rating);  // теперь это HTML строка
          const color = this.getRatingColor(ratingData.rating);
          const votesFormatted = this.formatVotes(ratingData.votes);

          const starsLine = document.createElement('div'); 
          starsLine.className = 'stars-line';
          const starsSpan = document.createElement('span'); 
          starsSpan.className = 'stars';
          starsSpan.title = `${ratingData.rating.toFixed(2)}/10`;
          starsSpan.innerHTML = stars;  // ← ВАЖНО: innerHTML, НЕ textContent
          starsLine.appendChild(starsSpan);

          const numbersLine = document.createElement('div'); 
          numbersLine.className = 'numbers-line';
          const valueSpan = document.createElement('span'); 
          valueSpan.className = 'value'; 
          valueSpan.style.color = color; 
          valueSpan.textContent = ratingData.rating.toFixed(1);
          const votesSpan = document.createElement('span'); 
          votesSpan.className = 'votes'; 
          votesSpan.textContent = `(${votesFormatted})`;
          numbersLine.appendChild(valueSpan); 
          numbersLine.appendChild(votesSpan);

          if (ratingData.source === 'exact') {
            const checkSpan = document.createElement('span'); 
            checkSpan.className = 'check'; 
            checkSpan.textContent = '✓';
            numbersLine.appendChild(checkSpan);
          }

          ratingElement.appendChild(starsLine); 
          ratingElement.appendChild(numbersLine);
          container.appendChild(ratingElement);
          if (titleLink.parentElement) titleLink.parentElement.insertBefore(container, titleLink);
        }

        this.addExternalRatingsToCard(card, ratingData);
      } catch (error) { 
        console.debug('[HDrezka] displayRatingOnCard error:', error.message || error); 
      }
    }

     getTenStars(rating) {
      const starCount = Math.round(rating);
      const fullStars = Math.floor(starCount);
      const hasHalf = (rating - fullStars) >= 0.5;
      
      let fullStarsHtml = '★'.repeat(fullStars);
      if (hasHalf) fullStarsHtml += '½';
      let emptyStarsHtml = '☆'.repeat(10 - fullStars - (hasHalf ? 1 : 0));
      
      // Возвращаем как HTML строку
      return `<span class="stars-full">${fullStarsHtml}</span><span class="stars-empty">${emptyStarsHtml}</span>`;
    }

    //Цвет рейтингов
    getRatingColor(rating) {
      const r = Math.round(rating * 10) / 10;
      if (r >= 7.0) return '#4CAF50';
      if (r >= 4.0) return '#FF9800'; 
      //if (r >= 3.0) return '#FF5722';
      return '#F44336';
    }

    formatVotes(votes) {
      if (!votes) return '0';
      if (votes >= 1000000) return (votes / 1000000).toFixed(1) + 'M';
      if (votes >= 1000) return (votes / 1000).toFixed(1) + 'K';
      return votes < 1000 ? votes.toString() : Math.floor(votes / 100) * 100 + '+';
    }

    async getFilmUrl(filmId) {
      try {
        const escapedId = CSS?.escape ? CSS.escape(filmId) : filmId.replace(/[!"#$%&'()*+,.\/:;<=>?@[\\\]^`{|}~]/g, '\\$&');
        const selector = `.b-content__inline_item[data-id="${escapedId}"]`;
        const card = document.querySelector(selector);
        if (!card) return null;

        const selectors = ['a[href*="/films/"]', 'a[href*="/series/"]', 'a[href*="/cartoons/"]', 'a[href*="/animation/"]', 'a[href*="/show/"]'];
        let link = null;
        for (const sel of selectors) {
          link = card.querySelector(sel);
          if (link) break;
        }
        if (!link) return null;
        let href = link.getAttribute('href');
        if (href && !href.startsWith('http')) href = window.location.origin + (href.startsWith('/') ? href : '/' + href);
        return href;
      } catch (error) { console.debug('[HDrezka] getFilmUrl error:', error.message || error); return null; }
    }

    async toggleRatings(show) {
      this.showRatings = show;
      if (!show) {
        // Удаляем только обычные рейтинги
        document.querySelectorAll('.hd-final-rating-container').forEach(el => el.remove());
        // Очищаем processedCards чтобы можно было снова обработать карточки для внешних рейтингов
        this.processedCards.clear();
        
        // Если внешние рейтинги включены, обновляем карточки только с ними
        if (this.showExternalRatings) {
          await this.refreshAllExternalRatings();
        }
      } else {
        await this.refreshRatings();
      }
    }

    async toggleExternalRatings(show) {
      this.showExternalRatings = show;
      if (show) {
        // Если внешние рейтинги включаются, обновляем все карточки
        await this.refreshAllExternalRatings();
      } else {
        // Удаляем только внешние рейтинги
        this.hideAllExternalRatings();
      }
    }

    async refreshAllExternalRatings() {
      if (!this.showExternalRatings) return;
      const cards = document.querySelectorAll('.b-content__inline_item[data-id]');
      let updated = 0;
      for (const card of cards) {
        try {
          const filmId = card.getAttribute('data-id');
          if (!filmId) continue;
          
          // Если обычные рейтинги отключены, проверяем кэш для внешних рейтингов
          if (!this.showRatings) {
            const ratingData = CacheManager.getRatingFromMemory(filmId);
            if (ratingData) {
              this.addExternalRatingsToCard(card, ratingData);
              updated++;
            }
          } else {
            // Если обычные рейтинги включены, обновляем внешние для карточек с рейтингами
            if (card.querySelector('.hd-final-rating-container')) {
              const ratingData = CacheManager.getRatingFromMemory(filmId);
              if (ratingData) {
                this.addExternalRatingsToCard(card, ratingData);
                updated++;
              }
            }
          }
        } catch (err) { console.debug('[HDrezka] refreshAllExternalRatings error:', err.message || err); }
      }
      console.log(`[HDrezka] Внешние рейтинги обновлены для ${updated} карточек`);
    }

    hideAllExternalRatings() {
      document.querySelectorAll('.external-ratings-container').forEach(el => el.remove());
    }

    async refreshRatings() {
      this.processedCards.clear();
      document.querySelectorAll('.hd-final-rating-container').forEach(el => el.remove());
      document.querySelectorAll('.external-ratings-container').forEach(el => el.remove());
      if (this.showRatings || this.showExternalRatings) await this.init();
    }

    async clearCache() {
      try {
        const memoryCount = CacheManager.getMemoryCount();
        // Clear memory cache
        CacheManager.clearMemoryCache();

        const processedCount = this.processedCards.size;
        this.processedCards.clear();
        document.querySelectorAll('.hd-final-rating-container').forEach(el => el.remove());
        document.querySelectorAll('.external-ratings-container').forEach(el => el.remove());
        this.stats = { cached: 0, fetched: 0 };

        try {
          const response = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Таймаут очистки кэша (10 сек)')), 10000);
            chrome.runtime.sendMessage({ action: 'clearGlobalCache' }, (resp) => {
              clearTimeout(timeout);
              const err = chrome.runtime.lastError;
              if (err) return reject(err);
              resolve(resp);
            });
          });

          if (response?.success) {
            return { success: true, message: 'Кэш успешно очищен!', details: { memoryCleared: true, domCleared: true, statsReset: true, globalCacheCleared: true, processedCards: processedCount, memoryRecords: memoryCount } };
          } else {
            throw new Error(response?.message || 'Ошибка очистки глобального кэша');
          }
        } catch (swError) {
          console.debug('[HDrezka] Очистка SW не удалась:', swError.message || swError);
          // Local fallback
          const data = await Storage.get(null);
          const keysToRemove = [];
          let localDeleted = 0;
          for (const key in data) {
            if (key.startsWith('hdfinal_') || key === 'hdrezka_last_full_update') {
              keysToRemove.push(key);
              localDeleted++;
            }
          }
          if (keysToRemove.length > 0) await Storage.remove(keysToRemove);
          await Storage.set({ hdrezka_last_full_update: Date.now().toString() });
          return { success: true, message: `Локальный кэш очищен (${processedCount} карточек, ${localDeleted} записей)`, details: { memoryCleared: true, domCleared: true, statsReset: true, globalCacheCleared: false, localCacheCleared: true, processedCards: processedCount, memoryRecords: memoryCount, storageRecords: localDeleted } };
        }
      } catch (error) {
        console.debug('[HDrezka] clearCache error:', error.message || error);
        return { success: false, message: `Ошибка очистки кэша: ${error.message}`, error: error.toString() };
      }
    }

    async getInfo() {
      try {
        return { 
          hostname: window.location.hostname, 
          processedCards: this.processedCards.size, 
          cached: this.stats.cached, 
          fetched: this.stats.fetched, 
          showRatings: this.showRatings, 
          showExternalRatings: this.showExternalRatings 
        };
      } catch (e) {
        console.debug('[HDrezka] getInfo error:', e.message || e);
        return { 
          hostname: window.location.hostname, 
          processedCards: 0, 
          cached: this.stats.cached, 
          fetched: this.stats.fetched, 
          showRatings: this.showRatings, 
          showExternalRatings: this.showExternalRatings 
        };
      }
    }

    async getCacheInfo() {
      try {
        const data = await Storage.get(null);
        const cacheKeys = Object.keys(data).filter(k => k.startsWith('hdfinal_'));
        let newest = 0, oldest = Date.now(), size = 0;
        cacheKeys.forEach(key => {
          try {
            const entry = data[key];
            if (entry && entry.time) {
              size += JSON.stringify(entry).length;
              newest = Math.max(newest, entry.time);
              oldest = Math.min(oldest, entry.time);
            }
          } catch (e) {}
        });
        const lastFullUpdateData = await Storage.get('hdrezka_last_full_update');
        const lastFullUpdate = parseInt(lastFullUpdateData.hdrezka_last_full_update || Date.now(), 10);
        const timeSinceUpdate = Date.now() - lastFullUpdate;
        const timeToUpdate = this.cacheDuration - timeSinceUpdate;

        let nextUpdateText = '';
        if (timeToUpdate > 0) {
          const hours = Math.floor(timeToUpdate / (1000 * 60 * 60));
          const minutes = Math.floor((timeToUpdate % (1000 * 60 * 60)) / (1000 * 60));
          nextUpdateText = hours > 0 ? `через ${hours}ч ${minutes}м` : `через ${minutes} минут`;
        } else nextUpdateText = 'пора обновить';

        const ageInHours = newest > 0 ? (Date.now() - newest) / (1000 * 60 * 60) : 0;
        let ageText;
        if (newest === 0) ageText = 'Нет данных';
        else if (ageInHours < 1) {
          const minutes = Math.floor((Date.now() - newest) / (1000 * 60));
          ageText = minutes < 1 ? 'только что' : `${minutes} мин назад`;
        } else if (ageInHours < 24) {
          const hours = Math.floor(ageInHours);
          ageText = `${hours} час${hours === 1 ? '' : 'а'} назад`;
        } else {
          const days = Math.floor(ageInHours / 24);
          ageText = `${days} дн${days === 1 ? 'ень' : 'я'} назад`;
        }

        return { age: ageText, nextUpdate: nextUpdateText, count: cacheKeys.length, maxCount: MAX_CACHE_SIZE, cached: this.stats.cached, fetched: this.stats.fetched, processedCards: this.processedCards.size, sizeKB: Math.round(size / 1024), lastUpdateTime: new Date(lastFullUpdate).toLocaleTimeString(), lastUpdateDate: new Date(lastFullUpdate).toLocaleDateString(), showRatings: this.showRatings, showExternalRatings: this.showExternalRatings };
      } catch (e) {
        console.debug('[HDrezka] getCacheInfo error:', e.message || e);
        return { age: 'Ошибка', nextUpdate: '?', count: 0, maxCount: MAX_CACHE_SIZE, cached: this.stats.cached, fetched: this.stats.fetched, processedCards: this.processedCards.size, showRatings: this.showRatings, showExternalRatings: this.showExternalRatings };
      }
    }

    sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

    destroy() {
      if (this.observer) { this.observer.disconnect(); this.observer = null; }
      clearTimeout(this.debounceTimer);
      if (this.urlCheckInterval) { clearInterval(this.urlCheckInterval); this.urlCheckInterval = null; }
      this.removeAllEventListeners();
      if (history.pushState.__original) { history.pushState = history.pushState.__original; delete history.pushState.__original; }
      if (history.replaceState.__original) { history.replaceState = history.replaceState.__original; delete history.replaceState.__original; }
      this.eventHandlers = [];
      if (window.HDrezkaFinal === this) window.HDrezkaFinal = null;
      console.debug('[HDrezka] Уничтожен');
    }
  } // end class

  // ==================== INITIALIZATION ====================
  let app = null;
  let initTimer = null;

  async function initializeExtension() {
    try {
      const ok = await shouldWorkOnThisPage();
      if (!ok) return;


      if (app) { app.destroy(); app = null; }
      if (initTimer) { clearTimeout(initTimer); initTimer = null; }
      app = new HDrezkaFinalRatings();
      initTimer = setTimeout(() => {
        if (app) app.init();
      }, 800);

      // URL change detection
      let lastUrl = window.location.href;
      setInterval(() => {
        const currentUrl = window.location.href;
        if (currentUrl !== lastUrl) {
          lastUrl = currentUrl;
          if (app) { app.processedCards.clear(); app.debounceProcess(); }
          else initializeExtension();
        }
      }, 1500);

      window.HDrezkaFinal = app;
      console.log('[HDrezka] Инициализирован для', window.location.href);
    } catch (error) {
      console.error('[HDrezka] Ошибка инициализации расширения:', error);
    }
  }

  // ==================== MESSAGE HANDLER ====================
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    (async () => {
      try {
        if (app) {
          switch (request.action) {
            case 'checkIsRezka': {
              const should = await shouldWorkOnThisPage();
              sendResponse({ success: true, isRezka: should, url: window.location.href });
              return;
            }
            case 'refresh': {
              await app.refreshRatings();
              sendResponse({ success: true });
              return;
            }
            case 'clearCache': {
              const res = await app.clearCache();
              sendResponse(res);
              return;
            }
            case 'getInfo': {
              const info = await app.getInfo();
              sendResponse({ success: true, data: info });
              return;
            }
            case 'getCacheInfo': {
              const cacheInfo = await app.getCacheInfo();
              sendResponse({ success: true, data: cacheInfo });
              return;
            }
            case 'toggleRatings': {
              await app.toggleRatings(request.show);
              sendResponse({ success: true });
              return;
            }
            case 'toggleExternalRatings': {
              await app.toggleExternalRatings(request.show);
              sendResponse({ success: true });
              return;
            }
                      case 'checkHasPlayer': {
            try {
              // Проверяем наличие плеера несколькими способами
              const hasPlayer = !!(document.querySelector('video') || 
                                  window.CDNPlayerInfo ||
                                  document.querySelector('.b-player') ||
                                  document.querySelector('.b-player__video') ||
                                  document.querySelector('#cdn_player') ||
                                  document.querySelector('[data-player]') ||
                                  document.querySelector('iframe[src*="voidboost"]') ||
                                  document.querySelector('iframe[src*="vdbmate"]'));
              
              sendResponse({ success: true, hasPlayer });
            } catch (e) {
              console.debug('[HDrezka] Ошибка проверки плеера:', e.message || e);
              sendResponse({ success: false, error: e.message });
            }
            return;
          }
            // НОВЫЙ CASE: Получение качества видео
            case 'getVideoQuality': {
              try {
                const quality = await getCurrentVideoQuality();
                sendResponse({ success: true, quality });
              } catch (e) {
                console.debug('[HDrezka] Ошибка получения качества:', e.message || e);
                sendResponse({ 
                  success: false, 
                  error: e.message || String(e),
                  note: 'Проверьте, что видео воспроизводится'
                });
              }
              return;
            }
          }
        }

        // Actions handled without app
        switch (request.action) {
          case 'getCurrentVideoForDownload': {
            try {
              const videoData = await getCurrentVideoUrlForDownload();
              if (videoData) sendResponse({ success: true, videoData });
              else sendResponse({ success: false, error: 'Видео не найдено. Убедитесь, что видео воспроизводится и выбрано нужное качество.', needInstruction: true });
            } catch (e) {
              sendResponse({ success: false, error: e.message || String(e) });
            }
            return;
          }

          case 'getSubtitlesFallback': {
            // Request service worker to run MAIN world extraction and return subtitles
            try {
              chrome.runtime.sendMessage({ action: 'getSubtitles', tabId: sender?.tab?.id }, (resp) => {
                const err = chrome.runtime.lastError;
                if (err) sendResponse({ success: false, error: err.message || String(err) });
                else sendResponse(resp);
              });
            } catch (err) {
              sendResponse({ success: false, error: err.message || String(err) });
            }
            return true; // async
          }

          case 'checkVideoPage': {
            try {
              const isVideoPage = window.location.pathname.includes('/films/') || window.location.pathname.includes('/series/') || window.location.pathname.includes('/cartoons/') || window.location.pathname.includes('/animation/');
              sendResponse({ success: true, data: { isVideoPage, url: window.location.href, isSeries: window.location.pathname.includes('/series/') || window.location.pathname.includes('/cartoons/') } });
            } catch (e) {
              sendResponse({ success: false, error: e.message || String(e) });
            }
            return;
          }

          // НОВЫЙ: Получение качества видео (без app)
          case 'getVideoQuality': {
            try {
              const quality = await getCurrentVideoQuality();
              sendResponse({ success: true, quality });
            } catch (e) {
              console.debug('[HDrezka] Ошибка получения качества (без app):', e.message || e);
              sendResponse({ 
                success: false, 
                error: e.message || String(e),
                note: 'Попробуйте запустить видео на странице'
              });
            }
            return;
          }

          default:
            sendResponse({ success: false, error: 'Неизвестное действие: ' + request.action });
            return;
        }
      } catch (error) {
        console.error('[HDrezka] onMessage handler error:', error);
        sendResponse({ success: false, error: error.message || String(error) });
      }
    })();

    return true;
  });

  // ==================== START ====================
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeExtension);
  } else {
    initializeExtension();
  }

  window.addEventListener('beforeunload', () => {
    if (app) { app.destroy(); app = null; }
    // globals are now managed by CacheManager, no need to clear
    console.debug('[HDrezka] Страница выгружается');
  });
}
