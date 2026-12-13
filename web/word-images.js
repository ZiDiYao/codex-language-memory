// Paused for review. Stale capabilities and saved preferences cannot enable image work.
export const WORD_IMAGES_RELEASE_ENABLED = false;

export function wordImagesAvailable(settings) {
  return WORD_IMAGES_RELEASE_ENABLED && settings?._capabilities?.word_images === true && settings.word_images_enabled !== false;
}

const MAX_IMAGE_LENGTH = 8 * 1024 * 1024;
const RASTER_DATA = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

function httpsUrl(value, hosts) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

/** Only bounded raster data or the image provider's own public thumbnails are displayable. */
export function wordImageSource(image) {
  if (image?.status !== "ready") return null;
  if (typeof image.data_url === "string" && image.data_url.length <= MAX_IMAGE_LENGTH && RASTER_DATA.test(image.data_url))
    return image.data_url;
  const source = httpsUrl(image.url, ["upload.wikimedia.org"]);
  if (!source) return null;
  const url = new URL(source);
  return !url.search && !url.hash && /^\/wikipedia\/commons\//.test(url.pathname)
    && /\.(?:jpe?g|png|webp|gif)$/i.test(url.pathname) ? source : null;
}

/** Portrait and near-square media fit a square; all other media use the wide frame. */
export function wordImageFormat(width, height) {
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 && width / height <= 1.2
    ? "square" : "landscape";
}

function label(t, key, fallback) {
  const value = t?.(key);
  return typeof value === "string" && value && value !== key ? value : fallback;
}

/** Shared loaded-image and credit rendering for Quiz and expanded records. */
export class WordImageView {
  constructor({ root, image, credit, placeholder, frame = image.parentElement, stage = frame?.parentElement, t, quiz = false, onVisibilityChange = () => {},
    releaseEnabled = WORD_IMAGES_RELEASE_ENABLED }) {
    Object.assign(this, { root, image, credit, placeholder, frame, stage, t, quiz, onVisibilityChange, releaseEnabled });
    this.version = 0;
    this.source = null;
    this.loaded = false;
    this.clear();
  }

  setFormat(format) {
    if (this.frame) this.frame.dataset.format = format === "square" ? "square" : "landscape";
  }

  visible(visible) {
    const changed = this.loaded !== visible;
    this.loaded = visible;
    const placeholder = !visible && this.quiz && this.showPlaceholder;
    this.root.hidden = !visible && !placeholder;
    this.image.hidden = !visible;
    if (this.credit) this.credit.hidden = !visible || !this.credit.children.length;
    if (this.placeholder) this.placeholder.hidden = !placeholder;
    if (changed) this.onVisibilityChange(visible);
  }

  clear({ placeholder = false } = {}) {
    this.showPlaceholder = this.quiz && placeholder;
    this.setFormat("landscape");
    ++this.version;
    this.source = null;
    this.image.onload = this.image.onerror = null;
    this.image.removeAttribute("src");
    this.image.removeAttribute("title");
    this.image.alt = "";
    this.credit?.replaceChildren();
    this.visible(false);
  }

  render(image, { enabled = true, showPlaceholder = false } = {}) {
    this.showPlaceholder = this.quiz && showPlaceholder;
    const source = this.releaseEnabled === true && enabled ? wordImageSource(image) : null;
    if (!source) { this.clear({ placeholder: showPlaceholder }); return false; }
    this.image.alt = label(this.t, this.quiz ? "wordImageQuizAlt" : "wordImageAlt", this.quiz ? "Image clue" : "Word illustration");
    this.image.referrerPolicy = "no-referrer";
    this.image.decoding = "async";
    this.image.removeAttribute("title");
    this.renderCredit(image);
    if (this.source === source) {
      this.visible(this.loaded);
      return true;
    }
    const version = ++this.version;
    this.setFormat("landscape");
    this.source = source;
    this.visible(false);
    this.image.onload = () => {
      if (version !== this.version || this.source !== source) return;
      this.setFormat(wordImageFormat(this.image.naturalWidth, this.image.naturalHeight));
      this.visible(true);
    };
    this.image.onerror = () => {
      if (version !== this.version || this.source !== source) return;
      ++this.version;
      this.image.onload = this.image.onerror = null;
      this.image.removeAttribute("src");
      this.setFormat("landscape");
      this.visible(false);
    };
    this.image.src = source;
    return true;
  }

  renderCredit(image) {
    if (!this.credit) return;
    const nodes = [];
    const source = httpsUrl(image.source_url, ["commons.wikimedia.org"]);
    if (source) {
      const link = document.createElement("a");
      link.href = source;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = label(this.t, "wordImageSource", "Image source");
      nodes.push(link);
    }
    if (typeof image.author === "string" && image.author.trim()) {
      const author = document.createElement("span");
      author.textContent = image.author.trim().slice(0, 300);
      nodes.push(author);
    }
    if (typeof image.license === "string" && image.license.trim()) {
      const licenseUrl = httpsUrl(image.license_url, ["creativecommons.org", "commons.wikimedia.org"]);
      const license = document.createElement(licenseUrl ? "a" : "span");
      license.textContent = image.license.trim().slice(0, 100);
      if (licenseUrl) { license.href = licenseUrl; license.target = "_blank"; license.rel = "noopener noreferrer"; }
      nodes.push(license);
    }
    this.credit.replaceChildren(...nodes);
  }
}

export function createWordImageView({ t, className = "entry-word-image", quiz = false, onVisibilityChange,
  releaseEnabled = WORD_IMAGES_RELEASE_ENABLED } = {}) {
  const root = document.createElement("figure"), image = document.createElement("img"), credit = document.createElement("figcaption");
  const stage = document.createElement("div"), frame = document.createElement("div");
  root.className = className;
  stage.className = "word-image-stage";
  frame.className = "word-image-frame";
  frame.dataset.format = "landscape";
  image.className = "word-image-content";
  credit.className = "word-image-credit";
  frame.append(image);
  stage.append(frame);
  root.append(stage, credit);
  return new WordImageView({ root, image, credit, stage, frame, t, quiz, onVisibilityChange, releaseEnabled });
}

export function wordImageRetryDelay(image, now = Date.now()) {
  const retryAt = typeof image?.retry_after === "string" ? Date.parse(image.retry_after) : NaN;
  return Math.max(60_000, Math.min(300_000, Number.isFinite(retryAt) ? retryAt - now : 60_000));
}

/** Poll only an active failed picture; hidden pages wait until visible again. */
export class WordImageRetry {
  constructor({ canRun, retry, page = globalThis.document, now = () => Date.now(),
    releaseEnabled = WORD_IMAGES_RELEASE_ENABLED,
    setTimer = (callback, delay) => setTimeout(callback, delay), clearTimer = timer => clearTimeout(timer) }) {
    Object.assign(this, { canRun, retry, page, now, setTimer, clearTimer, releaseEnabled });
    this.version = 0;
    this.timerVersion = 0;
    this.onVisibility = () => {
      if (!this.active) return;
      if (!this.canRun()) { this.clear(); return; }
      if (this.page?.visibilityState === "hidden") this.stopTimer();
      else this.arm();
    };
  }

  stopTimer() {
    ++this.timerVersion;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  clear() {
    ++this.version;
    this.stopTimer();
    this.page?.removeEventListener?.("visibilitychange", this.onVisibility);
    this.active = false;
    this.image = null;
  }

  schedule(image) {
    this.clear();
    if (this.releaseEnabled !== true || image?.status !== "unavailable" || !this.canRun()) return;
    this.active = true;
    this.image = image;
    this.page?.addEventListener?.("visibilitychange", this.onVisibility);
    this.arm();
  }

  arm() {
    if (this.releaseEnabled !== true || !this.active || this.timer !== undefined || this.page?.visibilityState === "hidden") return;
    const version = this.version;
    const timerVersion = this.timerVersion;
    this.timer = this.setTimer(() => {
      if (this.timerVersion !== timerVersion) return;
      this.timer = undefined;
      if (this.releaseEnabled !== true || !this.active || this.version !== version) return;
      if (!this.canRun()) { this.clear(); return; }
      if (this.page?.visibilityState === "hidden") return;
      const image = this.image;
      this.clear();
      const requestVersion = this.version;
      try {
        Promise.resolve(this.retry()).catch(() => {
          if (this.version === requestVersion && this.canRun()) this.schedule(image);
        });
      } catch {
        if (this.version === requestVersion && this.canRun()) this.schedule(image);
      }
    }, wordImageRetryDelay(this.image, this.now()));
    this.timer?.unref?.();
  }
}
