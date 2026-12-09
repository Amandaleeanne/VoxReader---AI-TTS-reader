import { ArticleDocument } from '../types';
import { tokenizeWords, decodeHtmlAndNormalizeQuotes, parseTextIntoDocument, reconcileBrokenParagraphs } from './textParser';
import { SAMPLE_ARTICLES } from '../data/sampleArticles';
import { detectMashedTruthTableInParagraphText } from './tableDetector';
import { getDocumentHashCode } from './fileHasher';


const DB_NAME = 'voxread_db';
const DB_VERSION = 1;
const STORE_NAME = 'articles';
const SETTINGS_KEY = 'voxread_voice_settings';
const DISPLAY_KEY = 'voxread_display_settings';
const ACTIVE_DOC_ID_KEY = 'voxread_active_doc_id';

/**
 * Ensures any article loaded from storage has full punctuation on all word tokens,
 * and fixes any HTML entities or broken quote codes (e.g. 8220;, &#8221, &#8217;).
 */
export function sanitizeStoredArticle(doc: ArticleDocument): ArticleDocument {
  if (!doc || !doc.paragraphs) return doc;

  // If this is a sample article that was updated with math/tables, sync with latest version
  if (doc.id && doc.id.startsWith('sample-')) {
    const sample = SAMPLE_ARTICLES.find((s) => s.id === doc.id);
    const sampleHasStructuredBlocks =
      Boolean(sample) && (sample!.content.includes('|') || sample!.content.includes('$$'));
    const missingExpectedStructure =
      sampleHasStructuredBlocks &&
      !doc.paragraphs.some((p) => p.blockType === 'table' || p.blockType === 'math');

    if (sample && (sample.content !== doc.rawContent || missingExpectedStructure)) {
      const reParsed = parseTextIntoDocument(sample.content, {
        title: sample.title,
        author: sample.author,
        fileType: 'manual',
        id: sample.id,
        docNavigation: doc.docNavigation,
      });
      reParsed.lastReadSentenceIndex = doc.lastReadSentenceIndex || 0;
      reParsed.favorite = doc.favorite;
      saveArticleToStorage(reParsed).catch(() => {});
      return reParsed;
    }
  }

  // Only re-parse plain text / markdown / webpage docs if they have unparsed markdown tables or display math.
  // Never overwrite PDF/EPUB documents or documents carrying visual image crops.
  const isRichBinaryDoc = doc.fileType === 'pdf' || doc.fileType === 'epub';
  const hasVisualCrops = doc.paragraphs.some((p) =>
    Boolean(p.imageUrl || p.tableData?.imageUrl || p.figureData?.imageUrl || p.mathData?.imageUrl)
  );
  const needsUnparsedTable =
    !doc.paragraphs.some((p) => p.blockType === 'table') &&
    (doc.rawContent.includes('|') ||
      Boolean(detectMashedTruthTableInParagraphText(doc.rawContent)) ||
      /\b(T\s+T\s+T|True\s+True|1\s+0\s+0)\b/i.test(doc.rawContent));
  const needsUnparsedMath =
    doc.rawContent.includes('$$') && !doc.paragraphs.some((p) => p.blockType === 'math');

  if (!isRichBinaryDoc && !hasVisualCrops && doc.rawContent && (needsUnparsedTable || needsUnparsedMath)) {
    const reParsed = parseTextIntoDocument(doc.rawContent, {
      title: doc.title,
      author: doc.author,
      domain: doc.domain,
      sourceUrl: doc.sourceUrl,
      fileType: doc.fileType,
      id: doc.id,
      docNavigation: doc.docNavigation,
      metadataDetails: doc.metadataDetails,
    });
    reParsed.lastReadSentenceIndex = doc.lastReadSentenceIndex || 0;
    reParsed.favorite = doc.favorite;
    saveArticleToStorage(reParsed).catch(() => {});
    return reParsed;
  }

  let changed = false;

  // If document contains prose paragraphs with mashed truth tables, reconcile them into structured tables
  const hasMashedTruthTable = doc.paragraphs.some(
    (p) => p.blockType === 'paragraph' && !p.tableData && detectMashedTruthTableInParagraphText(p.rawText)
  );
  if (hasMashedTruthTable) {
    const updatedParagraphs = reconcileBrokenParagraphs(doc.paragraphs);
    doc = { ...doc, paragraphs: updatedParagraphs };
    changed = true;
  }

  const rawCleanTitle = decodeHtmlAndNormalizeQuotes(doc.title || '');
  if (rawCleanTitle !== doc.title) {
    doc = { ...doc, title: rawCleanTitle };
    changed = true;
  }

  if (doc.rawContent) {
    const rawCleanContent = decodeHtmlAndNormalizeQuotes(doc.rawContent);
    if (rawCleanContent !== doc.rawContent) {
      doc = { ...doc, rawContent: rawCleanContent };
      changed = true;
    }
  }

  // Ensure file hashCode is initialized in metadata for O(1) duplicate lookup
  const computedHash = getDocumentHashCode(doc);
  if (!doc.hashCode || doc.hashCode !== computedHash) {
    doc = {
      ...doc,
      hashCode: computedHash,
      metadataDetails: {
        ...doc.metadataDetails,
        hashCode: computedHash,
      },
    };
    changed = true;
  }

  const updatedParagraphs = doc.paragraphs.map((p) => {
    let isHeading = p.isHeading;
    let headingLevel = p.headingLevel;
    const headingMatch = p.rawText?.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch && !isHeading && p.blockType !== 'math' && p.blockType !== 'figure' && p.blockType !== 'table') {
      isHeading = true;
      headingLevel = headingMatch[1].length;
      changed = true;
    }

    const cleanRawText = p.rawText ? decodeHtmlAndNormalizeQuotes(p.rawText) : p.rawText;
    if (cleanRawText !== p.rawText) {
      changed = true;
    }

    let updatedTableData = p.tableData;
    if (p.tableData) {
      const cleanHeaders = p.tableData.headers.map((h) => decodeHtmlAndNormalizeQuotes(h));
      const cleanRows = p.tableData.rows.map((row) => row.map((c) => decodeHtmlAndNormalizeQuotes(c)));
      const cleanTitle = p.tableData.title ? decodeHtmlAndNormalizeQuotes(p.tableData.title) : undefined;
      updatedTableData = {
        ...p.tableData,
        headers: cleanHeaders,
        rows: cleanRows,
        title: cleanTitle,
      };
      if (
        cleanTitle !== p.tableData.title ||
        cleanHeaders.some((h, idx) => h !== p.tableData!.headers[idx]) ||
        cleanRows.some((r, rIdx) => r.some((c, cIdx) => c !== p.tableData!.rows[rIdx]?.[cIdx]))
      ) {
        changed = true;
      }
    }

    let updatedMathData = p.mathData;
    if (p.mathData) {
      const cleanMathTitle = p.mathData.title ? decodeHtmlAndNormalizeQuotes(p.mathData.title) : p.mathData.title;
      const cleanProblemText = p.mathData.problemText
        ? decodeHtmlAndNormalizeQuotes(p.mathData.problemText)
        : p.mathData.problemText;
      if (cleanMathTitle !== p.mathData.title || cleanProblemText !== p.mathData.problemText) {
        updatedMathData = {
          ...p.mathData,
          title: cleanMathTitle,
          problemText: cleanProblemText,
        };
        changed = true;
      }
    }

    return {
      ...p,
      rawText: cleanRawText,
      tableData: updatedTableData,
      mathData: updatedMathData,
      isHeading,
      headingLevel,
      sentences: p.sentences.map((s) => {
        let currentSentenceText = s.text;
        const textHasMailto = /\bmailto:/i.test(currentSentenceText);
        if (textHasMailto) {
          currentSentenceText = currentSentenceText
            .replace(/\bmailto:\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/gi, '$1')
            .replace(/\bmailto:\s*/gi, '');
          changed = true;
        }

        const textHasEntities = /&(?:#\s*\d+|#x[0-9a-f]+|[a-z]+);?|822[01];?|821[67];?|2\s*\^\s*n\b|2\s*n\s+possible/i.test(currentSentenceText);
        if (textHasEntities) {
          currentSentenceText = decodeHtmlAndNormalizeQuotes(currentSentenceText);
          changed = true;
        }

        if (doc.fileType === 'pdf' && /[¼ðÞþ¨]/.test(currentSentenceText)) {
          currentSentenceText = currentSentenceText
            .replace(/¼/g, '=')
            .replace(/ð/g, '(')
            .replace(/Þ/g, ')')
            .replace(/þ/g, '+')
            .replace(/¨/g, '¯');
          changed = true;
        }

        const textWasModified = currentSentenceText !== s.text;
        const textHasPunctuation = /[.?!]/.test(currentSentenceText);
        const wordsMissingPunctuation =
          textWasModified ||
          !s.words ||
          s.words.length === 0 ||
          textHasEntities ||
          textHasMailto ||
          (textHasPunctuation && !s.words.some((w) => /[.?!]/.test(w.word)));

        if (wordsMissingPunctuation && currentSentenceText) {
          changed = true;
          return {
            ...s,
            text: currentSentenceText,
            words: tokenizeWords(currentSentenceText),
          };
        }
        return {
          ...s,
          text: currentSentenceText,
        };
      }),
    };
  });

  if (changed) {
    const updatedDoc = { ...doc, paragraphs: updatedParagraphs };
    saveArticleToStorage(updatedDoc).catch(() => {});
    return updatedDoc;
  }
  return doc;
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (cachedDbPromise) {
    return cachedDbPromise;
  }

  cachedDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      cachedDbPromise = null;
      return reject(new Error('IndexedDB not supported'));
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('lastOpenedAt', 'lastOpenedAt', { unique: false });
        store.createIndex('createdAt', 'createdAt', { unique: false });
        store.createIndex('favorite', 'favorite', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        cachedDbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      cachedDbPromise = null;
      reject(request.error);
    };
  });

  return cachedDbPromise;
}

/**
 * Save or update an article in IndexedDB.
 */
export async function saveArticleToStorage(article: ArticleDocument): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(article);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('Falling back to localStorage for article saving', err);
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      try {
        const key = `vox_doc_${article.id}`;
        localStorage.setItem(key, JSON.stringify(article));
      } catch (e) {
        console.error('LocalStorage full or quota exceeded', e);
      }
    }
  }
}

/**
 * Get all saved articles from storage.
 */
export async function getAllArticlesFromStorage(): Promise<ArticleDocument[]> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();

      req.onsuccess = () => {
        const rawDocs: ArticleDocument[] = req.result || [];
        const docs = rawDocs.map(sanitizeStoredArticle);
        docs.sort((a, b) => (b.lastOpenedAt || b.createdAt) - (a.lastOpenedAt || a.createdAt));
        resolve(docs);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB read failed, checking localStorage fallback', err);
    const docs: ArticleDocument[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('vox_doc_')) {
        try {
          const item = JSON.parse(localStorage.getItem(key) || '');
          if (item?.id) docs.push(sanitizeStoredArticle(item));
        } catch {
          // ignore
        }
      }
    }
    docs.sort((a, b) => (b.lastOpenedAt || b.createdAt) - (a.lastOpenedAt || a.createdAt));
    return docs;
  }
}

/**
 * Delete an article from storage.
 */
export async function deleteArticleFromStorage(id: string): Promise<void> {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(`vox_doc_${id}`);
  }
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(id);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Already cleaned localStorage above
  }
}

/**
 * Update reading progress (lastReadSentenceIndex).
 */
export async function updateArticleProgress(id: string, sentenceIndex: number): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(id);

    getReq.onsuccess = () => {
      const doc: ArticleDocument = getReq.result;
      if (doc) {
        doc.lastReadSentenceIndex = sentenceIndex;
        doc.lastOpenedAt = Date.now();
        store.put(doc);
      }
    };
  } catch {
    const key = `vox_doc_${id}`;
    const raw = localStorage.getItem(key);
    if (raw) {
      try {
        const doc = JSON.parse(raw);
        doc.lastReadSentenceIndex = sentenceIndex;
        doc.lastOpenedAt = Date.now();
        localStorage.setItem(key, JSON.stringify(doc));
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Toggle favorite status.
 */
export async function toggleArticleFavorite(id: string): Promise<boolean> {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);
      let nextFavorite = false;

      getReq.onsuccess = () => {
        const doc: ArticleDocument = getReq.result;
        if (doc) {
          doc.favorite = !doc.favorite;
          nextFavorite = doc.favorite;
          store.put(doc);
        }
      };
      tx.oncomplete = () => resolve(nextFavorite);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    if (typeof localStorage !== 'undefined') {
      const key = `vox_doc_${id}`;
      const raw = localStorage.getItem(key);
      if (raw) {
        try {
          const doc = JSON.parse(raw);
          doc.favorite = !doc.favorite;
          localStorage.setItem(key, JSON.stringify(doc));
          return doc.favorite;
        } catch {
          return false;
        }
      }
    }
    return false;
  }
}

export function saveActiveDocId(id: string | null) {
  if (id) {
    localStorage.setItem(ACTIVE_DOC_ID_KEY, id);
  } else {
    localStorage.removeItem(ACTIVE_DOC_ID_KEY);
  }
}

export function getActiveDocId(): string | null {
  return localStorage.getItem(ACTIVE_DOC_ID_KEY);
}

export function saveSettings<T>(key: string, settings: T) {
  localStorage.setItem(key, JSON.stringify(settings));
}

export function getSettings<T>(key: string, defaultValue: T): T {
  try {
    const item = localStorage.getItem(key);
    if (!item) return defaultValue;
    const parsed = JSON.parse(item);
    if (
      defaultValue &&
      typeof defaultValue === 'object' &&
      !Array.isArray(defaultValue) &&
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      return { ...defaultValue, ...parsed };
    }
    return parsed ?? defaultValue;
  } catch {
    return defaultValue;
  }
}

export { SETTINGS_KEY, DISPLAY_KEY };
