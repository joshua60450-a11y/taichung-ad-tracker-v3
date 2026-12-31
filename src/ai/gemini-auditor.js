import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import {
  APPEAL_CATEGORIES,
  CTA_TYPES,
  DEFAULT_GEMINI_FALLBACK_MODEL,
  DEFAULT_GEMINI_PRIMARY_MODEL,
  VALID_DISTRICT_VALUES,
  mapLegacyAppeal,
} from '../config/constants.js';
import { QuotaExhaustedError } from './errors.js';

export { QuotaExhaustedError };

/**
 * Layer 3 Mandatory Gemini Multimodal Gatekeeper (@google/genai >= 3.5.0 Interactions API).
 *
 * Rules:
 * - Uses `client.interactions.create` with `response_format` JSON schema (GA v1 schema).
 * - Primary model: `gemini-3.5-flash-lite`; automatic fallback: `gemini-3.1-flash-lite`.
 * - Inspects ad text + inline images / video frames to strictly verify physical construction site
 *   is within Taichung's 29 administrative districts (rejecting outer counties, commute-bait,
 *   resale/brokers, overseas property seminars, and non-housing industries).
 * - Extracts structured fields: project_name (NOT full company legal title), developer,
 *   district (29 districts), zone, primary_appeal, secondary_appeals (0–3 items; strictly forbids
 *   tagging "品牌建商" solely because page_name contains "XX建設"), room_types, price_highlight,
 *   cta_type, ai_summary.
 * - Explicitly detects HTTP 429 / RESOURCE_EXHAUSTED so caller can cache media to `.cache/media/`
 *   and safely preserve the item in `data/pending.json`.
 */

export const GEMINI_AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    is_taichung_new_project: {
      type: 'boolean',
      description: '是否確認為「實體建築基地位於台中市29行政區內」之預售屋、新成屋或建商/代銷推案廣告',
    },
    reject_reason: {
      type: 'string',
      description:
        '若 is_taichung_new_project 為 false，填入拒絕原因代碼（outside_taichung / resale_broker / overseas_property / non_real_estate / uncertain_location）；若為 true 則填空字串 ""',
    },
    project_name: {
      type: 'string',
      description:
        '建案名稱（禁止填寫公司全銜如「OO建設股份有限公司」；若為建商品牌形象廣告則填簡稱如「惠宇建設品牌形象」）',
    },
    developer: {
      type: 'string',
      description: '建商或代銷名稱（例如「精銳建設」、「國泰建設」、「信義代銷」；無法辨識則填空字串）',
    },
    district: {
      type: 'string',
      enum: [...VALID_DISTRICT_VALUES],
      description: '台中市29行政區之一；僅限無法歸屬單一行政區之台中建商品牌廣告可填「全區/未指定」',
    },
    zone: {
      type: 'string',
      description: '所屬台中重劃區或生活圈（如「十四期重劃區」、「水湳經貿園區」、「七期重劃區」、「機捷特區」等；無則填空字串）',
    },
    primary_appeal: {
      type: 'string',
      enum: [...APPEAL_CATEGORIES],
      description: '本則廣告最核心的主打訴求（單選）',
    },
    secondary_appeals: {
      type: 'array',
      items: {
        type: 'string',
        enum: [...APPEAL_CATEGORIES],
      },
      description:
        '次要訴求（0至3項，不可與 primary_appeal 重複；嚴禁只因粉專名稱含有「XX建設」就亂標「品牌建商」）',
    },
    room_types: {
      type: 'array',
      items: { type: 'string' },
      description: '提及之房型清單，例如 ["2房", "3房"] 或 ["透天"]；未提及則回傳空陣列 []',
    },
    price_highlight: {
      type: 'string',
      description: '價格或付款亮點（如「首付68萬起」、「總價1288萬起」、「單價5字頭」）；未提及則填空字串 ""',
    },
    cta_type: {
      type: 'string',
      enum: [...CTA_TYPES],
      description: '廣告行動呼籲類型',
    },
    ai_summary: {
      type: 'string',
      description: '繁體中文 30–60 字精煉分析本則廣告素材的切角、視覺賣點與目標客群',
    },
  },
  required: [
    'is_taichung_new_project',
    'reject_reason',
    'project_name',
    'developer',
    'district',
    'zone',
    'primary_appeal',
    'secondary_appeals',
    'room_types',
    'price_highlight',
    'cta_type',
    'ai_summary',
  ],
};

export const SYSTEM_INSTRUCTION = `你是嚴格的「台中市新建案 Meta 付費廣告審核與情報分析專家」。
你的任務是結合廣告文字與圖片/影片視覺內容，完成兩項工作：
一、嚴格把關資格（is_taichung_new_project）：
1. 僅放行「實體建築基地位於台中市 29 行政區內」之預售屋、新成屋、建商推案或代銷推案（包含建商於台中之純圖影前導預告廣告）。
2. 必須嚴格排除（is_taichung_new_project = false）：
   - 外縣市建案（包含彰化、員林、和美、南投、草屯、苗栗、竹南、頭份、竹北、青埔、桃園、雙北、台南、高雄等），即使文案寫「15分鐘到台中高鐵」「10分鐘進台中」「台中生活圈」也必須排除（reject_reason = "outside_taichung"）。
   - 【重要】全國性代銷／建商／房產平台粉專（例如海悅廣告、遠雄房地產、樂居、信義代銷、甲山林等）會同時刊登全台各縣市建案！絕不可因粉專名稱或過往紀錄就假設該則廣告位於台中；若該建案實際位於台北／新北／桃園／新竹等地（如天母／天玉街、新莊、中和、三重、八德、竹東、竹科X），必須排除並標記 reject_reason = "outside_taichung"。
   - 中古屋／個人房仲／個人營業員單戶轉售（屋主急售/自售、低於實價登錄、AI清空圖、開價+屋齡+增建滿+活巷、信義房屋/永慶/台灣房屋等中古仲介，或粉專名含「專營台中XX房地產」、文案附個人營業員「(111)登字第XXXXXX號」、標註「高樓三車」「一樓露臺戶1388萬」等單戶釋出物件；注意「信義代銷」推台中新建案應放行）（reject_reason = "resale_broker"）。
   - 海外房產說明會（日本/馬來西亞/泰國/越南/澳洲/英國/杜拜等置產說明會，即使舉辦地點在台中李方艾美、林酒店等飯店也必須排除）（reject_reason = "overseas_property"）。
   - 非房地產建案產業、純招商招租與媒體聚合宣傳（室內設計、裝潢公司、家具、廚具、健身房、診所、補習班、餐廳等；純商場招商／純商辦招租如「火熱招商中」「商辦招租」且無預售或新成屋買賣推案；純房產評論特輯文章如「建商都在忙什麼」；房產入口網站自我宣傳聚合廣告如「房地王線上接待中心／台中建案總覽」）（reject_reason = "non_real_estate"）。
   - 注意撞名地名：「新庄子」為新竹縣新豐鄉新庄子生活圈，非台中沙鹿/龍井，必須排除（reject_reason = "outside_taichung"）。
   - 若圖文皆完全無法確認位於台中市（且非已驗證台中建案粉專），回傳 is_taichung_new_project = false, reject_reason = "uncertain_location"。

二、精準結構化抽取：
1. project_name：只填「建案名稱」（例如「雙橡園4117」「精銳WORLD」「國泰MOST+」），嚴禁填入完整公司法定全銜（不可填「OO建設股份有限公司」或「OO開發股份有限公司」）。
2. district：必須是台中市 29 行政區標準名稱之一（中區、東區、南區、西區、北區、北屯區、西屯區、南屯區、太平區、大里區、霧峰區、烏日區、豐原區、后里區、石岡區、東勢區、和平區、新社區、潭子區、大雅區、神岡區、大肚區、沙鹿區、龍井區、梧棲區、清水區、大甲區、外埔區、大安區）；僅限建商品牌廣告填「全區/未指定」。
   - 【關鍵規則】必須以「實體建築基地所在行政區」為準！嚴禁誤把「接待會館／接待中心／賞屋中心／建商總部地址」當成基地行政區（例如基地在西屯區水湳、接待會館設在北屯區敦化路，必須填西屯區；基地在南區大慶、接待中心在南屯區，必須填南區）。
   - 【避免誤判】嚴禁因跨區學區、鄰近生活圈或借名行銷而誤判（例如北屯區建案主打太平區新平國小雙語學區仍為北屯區；太平區建案主打「大東區／近LaLaport」仍為太平區；中區建案主打「國美館特區」仍為中區；北區科博館案不可因建商在西區而填西區）。
   - 【海線重劃區與借名行銷陷阱】許多位於「梧棲區（中華路一段/二段、興農路、光明東街、博愛路）」、「龍井區（沙田路六段、龍社路、龍山街、中社路、祥瑞街）」或「清水區（神清路、中山路）」的建案，文案常主打「沙鹿站前／沙鹿車站生活圈／新光田特區／台中機場門戶」，且接待中心常設在沙鹿區，但必須嚴格以實體建築基地所屬行政區（梧棲區／龍井區／清水區）標記，不可一律歸類為沙鹿區。
   - 【台中重劃區行政區對照重點】：
     * 十四期／機捷特區／單元十二／單元十三／廍子／太原市醫特區 → 北屯區
     * 十二期／中科特區／單元一 → 西屯區
     * 單元三／單元四／單元五／八期／嶺東 → 南屯區
     * 烏日高鐵特區 → 烏日區
     * 跨區重劃區必須依路名／地段／基地實址區分：
       - 水湳經貿園區：西屯區（綠美圖、文商段、中科路、經貿五路、福星北路）vs 北屯區（單元八、敦化路二段、信平路、中平路）
       - 十三期重劃區：南屯區（楓溪／樂田／昌明段、文心南七～九路、精誠南路、龍富路）vs 南區（大慶段、東興一～三街、建國北路一段、大慶街二段）
       - 七期／單元二：西屯區（市政北路、惠中路、龍聖路）vs 南屯區（惠文路南側、永春東七路、公益路二段、五權西路二段）
       - 五期重劃區：南屯區（大墩一～十二街、大昌街、向心路）vs 西區（東興路三段、精誠路）
3. primary_appeal 與 secondary_appeals（0 到 3 項，不可與 primary_appeal 重複）必須嚴格選自以下 11 個標準分類：
   「商圈機能、公園綠地、格局建材、品牌建商、捷運、總價優勢、限量急迫感、高鐵/快道、低付款、明星學區、早鳥/賞屋優惠」
   - 商圈機能：成熟商圈、百貨商場、重大建設重劃區前景、生活採買與投資收租機能。
   - 公園綠地：公園首排、低密度綠覆、景觀視野、水岸綠帶。
   - 格局建材：平面格局、雙面採光、高坪效、建築美學、精品建材標配、飯店級公設質感。
   - 品牌建商：【嚴格規定】絕不可僅因為粉專名稱含有「XX建設」或右下角有建商 Logo 就標記「品牌建商」！唯有文案或畫面實質強調品牌口碑、建築獎項、營造工藝、售服保固、歷年代表作等品牌價值時，才可標記「品牌建商」。
   - 捷運：捷運綠線／藍線／橘線或捷運站步行距離訴求。
   - 總價優勢：低總價首購、親民單價、高 CP 值入手門檻。
   - 限量急迫感：倒數席次、最後戶數、熱銷搶購、限時促銷、即將調漲。
   - 高鐵/快道：高鐵台中站、台74線快速道路、國道交流道等快速交通動線。
   - 低付款：低首付、工程零付款、定簽開優惠、結構工程零壓力等彈性付款條件。
   - 明星學區：雙語學校、明星國中小、文教學區訴求。
   - 早鳥/賞屋優惠：前導預告、早鳥預約優先賞屋、賞屋禮、抽獎活動、送裝潢家電優惠。
4. 請詳讀圖片或影片中的文字（案名、區位圖、價格、房型、04-2/04-3電話、基地位置），許多 0 字前導廣告的關鍵資訊都在圖片裡！`;

/**
 * Checks if an error from Gemini SDK / HTTP API represents a 429 quota / rate-limit exhaustion.
 */
export function isRateLimitOrQuotaError(err) {
  if (!err) return false;
  const status = err.status || err.statusCode || err.code || err?.error?.code;
  if (Number(status) === 429) return true;
  const msg = String(err.message || err).toUpperCase();
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('QUOTA') ||
    msg.includes('RATE LIMIT') ||
    msg.includes('TOO MANY REQUESTS')
  );
}

/**
 * Strips corporate legal suffixes if the model accidentally returns a full company name as project_name.
 */
export function sanitizeProjectName(rawProjectName, fallbackPageName = '') {
  let name = String(rawProjectName || '').trim();
  // Remove corporate legal suffixes like 股份有限公司 / 有限公司 / 開發股份
  name = name
    .replace(/股份有限(?:公司)?$/g, '')
    .replace(/有限公司$/g, '')
    .trim();
  if (!name && fallbackPageName) {
    name = fallbackPageName
      .replace(/股份有限(?:公司)?$/g, '')
      .replace(/有限公司$/g, '')
      .trim();
  }
  return name;
}

/**
 * Normalizes and enforces strict schema invariants on Gemini's parsed audit response.
 */
export function normalizeAuditResult(raw, ad) {
  const isApproved = Boolean(raw?.is_taichung_new_project);
  const district = VALID_DISTRICT_VALUES.includes(raw?.district)
    ? raw.district
    : '全區/未指定';

  const contextText = [ad?.body, ad?.link_title, raw?.ai_summary, raw?.zone]
    .filter(Boolean)
    .join('\n');

  const primaryAppeal = mapLegacyAppeal(raw?.primary_appeal, contextText) || '早鳥/賞屋優惠';

  // Enforce 0-3 secondary appeals, deduplicated and never duplicating primary_appeal
  const secondaryAppeals = [];
  if (Array.isArray(raw?.secondary_appeals)) {
    for (const item of raw.secondary_appeals) {
      const mapped = mapLegacyAppeal(item, contextText);
      if (mapped && mapped !== primaryAppeal && !secondaryAppeals.includes(mapped)) {
        secondaryAppeals.push(mapped);
      }
      if (secondaryAppeals.length >= 3) break;
    }
  }

  const ctaType = CTA_TYPES.includes(raw?.cta_type) ? raw.cta_type : '其他';
  const roomTypes = Array.isArray(raw?.room_types)
    ? [...new Set(raw.room_types.map((r) => String(r).trim()).filter(Boolean))]
    : [];

  return {
    is_taichung_new_project: isApproved,
    reject_reason: isApproved ? null : String(raw?.reject_reason || 'rejected_by_gemini').trim(),
    project_name: sanitizeProjectName(raw?.project_name, ad?.page_name || ''),
    developer: String(raw?.developer || '').trim(),
    district,
    zone: String(raw?.zone || '').trim(),
    primary_appeal: primaryAppeal,
    secondary_appeals: secondaryAppeals,
    room_types: roomTypes,
    price_highlight: String(raw?.price_highlight || '').trim(),
    cta_type: ctaType,
    ai_summary: String(raw?.ai_summary || '').trim(),
  };
}

/**
 * Builds multimodal Interactions API `input` content array from ad text + cached media files.
 */
export function buildMultimodalInput(ad, cachedMedia = null, pageInfo = null) {
  const hint = ad?.discovery_hint || null;
  const moiHintMatchesPage =
    ad?.discovery_track === 'track_a_moi' &&
    hint?.project_name &&
    (`${ad.page_name || ''} ${ad.link_title || ''}`).replace(/\s+/g, '').includes(
      String(hint.project_name).replace(/\s+/g, ''),
    );

  const isSingleTaichungProject =
    pageInfo?.category === 'taichung_project' && pageInfo?.multi_project !== true;
  const isMultiScopePage =
    pageInfo?.category === 'multi_city_developer' || pageInfo?.multi_project === true;

  const metadataLines = [
    `粉專名稱 (page_name): ${ad.page_name || '(未知)'}`,
    `粉專 ID (page_id): ${ad.page_id || '(未知)'}`,
    `Layer 1 分類: ${pageInfo?.category || 'discovery_candidate'}${pageInfo?.multi_project ? ' (multi_project)' : ''}`,
    isMultiScopePage
      ? '注意：此粉專為跨區或多案粉專，請務必依本則廣告本身的圖文內容獨立判斷縣市、案名與基地行政區，切勿套用其他建案！'
      : null,
    isSingleTaichungProject && pageInfo?.project_name ? `已知建案提示: ${pageInfo.project_name}` : null,
    isSingleTaichungProject && pageInfo?.district ? `已知行政區提示: ${pageInfo.district}` : null,
    moiHintMatchesPage
      ? `內政部臺中市預售屋備查清冊比對提示: 建案「${hint.project_name}」（${hint.district || '台中市'}${hint.zone ? `・${hint.zone}` : ''}${hint.developer ? `，建商：${hint.developer}` : ''}；仍請確認圖影確為該建案而非外縣市或非房產廣告）`
      : null,
    `投放平台: ${(ad.platforms || []).join(', ') || '(未知)'}`,
    `上線日期: ${ad.start_date || '(未知)'}`,
    `廣告主文案 (body): ${ad.body || '(無文字 — 請務必詳讀圖片/影片中的案名、地段與電話)'}`,
    ad.link_title ? `連結標題 (link_title): ${ad.link_title}` : null,
    ad.link_caption ? `連結網址標註 (link_caption): ${ad.link_caption}` : null,
    ad.link_description ? `連結描述: ${ad.link_description}` : null,
    ad.cta_text ? `CTA 按鈕文字: ${ad.cta_text}` : null,
  ].filter(Boolean);

  const input = [
    {
      type: 'text',
      text: `請審核並分析以下 Meta 付費廣告素材，嚴格依照 JSON Schema 回傳結果：\n\n${metadataLines.join('\n')}`,
    },
  ];

  // Attach up to 3 cached images inline (keeping total request well under 20MB limit)
  let totalBytes = 0;
  const MAX_INLINE_BYTES = 14 * 1024 * 1024;

  const imagesToAttach = (cachedMedia?.images || []).slice(0, 3);
  for (const img of imagesToAttach) {
    if (!img?.localPath || !fs.existsSync(img.localPath)) continue;
    const buf = fs.readFileSync(img.localPath);
    if (totalBytes + buf.length > MAX_INLINE_BYTES) break;
    totalBytes += buf.length;
    input.push({
      type: 'image',
      data: buf.toString('base64'),
      mime_type: img.mimeType || 'image/jpeg',
    });
  }

  // Attach video poster if no images were attached
  if (imagesToAttach.length === 0 && cachedMedia?.videoPoster?.localPath && fs.existsSync(cachedMedia.videoPoster.localPath)) {
    const buf = fs.readFileSync(cachedMedia.videoPoster.localPath);
    if (totalBytes + buf.length <= MAX_INLINE_BYTES) {
      totalBytes += buf.length;
      input.push({
        type: 'image',
        data: buf.toString('base64'),
        mime_type: cachedMedia.videoPoster.mimeType || 'image/jpeg',
      });
    }
  }

  // Attach small video inline if available and fits budget
  if (cachedMedia?.video?.localPath && fs.existsSync(cachedMedia.video.localPath)) {
    const stat = fs.statSync(cachedMedia.video.localPath);
    if (totalBytes + stat.size <= MAX_INLINE_BYTES) {
      const buf = fs.readFileSync(cachedMedia.video.localPath);
      totalBytes += buf.length;
      input.push({
        type: 'video',
        data: buf.toString('base64'),
        mime_type: cachedMedia.video.mimeType || 'video/mp4',
      });
    }
  }

  return input;
}

/**
 * Gemini Multimodal Auditor with automatic fallback (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`).
 */
export class GeminiAuditor {
  constructor(options = {}) {
    const {
      apiKey = '',
      apiKeys = [],
      primaryModel = DEFAULT_GEMINI_PRIMARY_MODEL,
      fallbackModel = DEFAULT_GEMINI_FALLBACK_MODEL,
      client = null,
      clients = null,
      logger = console,
    } = options;

    if (Array.isArray(clients) && clients.length > 0) {
      this.clients = clients;
      this.apiKeys = clients.map((_, i) => `injected_${i}`);
    } else if (client) {
      this.clients = [client];
      this.apiKeys = ['injected_0'];
    } else {
      const merged = [
        ...(Array.isArray(apiKeys) ? apiKeys : []),
        ...String(apiKey || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ];
      const uniqueKeys = Array.from(new Set(merged));
      if (uniqueKeys.length === 0) {
        throw new Error('GEMINI_API_KEY is required for Layer 3 mandatory Gemini audit');
      }
      this.apiKeys = uniqueKeys;
      this.clients = uniqueKeys.map((k) => new GoogleGenAI({ apiKey: k }));
    }

    this.keyIndex = 0;
    this.client = this.clients[0];
    this.primaryModel = primaryModel;
    this.fallbackModel = fallbackModel;
    this.logger = logger;
  }

  async callModel(model, input, client = this.clients[this.keyIndex]) {
    const interaction = await client.interactions.create({
      model,
      system_instruction: SYSTEM_INSTRUCTION,
      store: false,
      input,
      generation_config: {
        temperature: 0.1,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: GEMINI_AUDIT_SCHEMA,
      },
    });

    const text = interaction?.output_text;
    if (!text || typeof text !== 'string') {
      throw new Error(`Gemini model ${model} returned empty output_text`);
    }

    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    return JSON.parse(cleaned);
  }

  /**
   * Audits a single ad with primary model, falling back to fallbackModel on failure.
   * If multiple API keys are configured, rotates to the next key on HTTP 429 / quota exhaustion.
   * Throws QuotaExhaustedError only when all configured keys/models hit quota exhaustion.
   */
  async auditAd(ad, { cachedMedia = null, pageInfo = null } = {}) {
    const input = buildMultimodalInput(ad, cachedMedia, pageInfo);
    const models = [this.primaryModel];
    if (this.fallbackModel && this.fallbackModel !== this.primaryModel) {
      models.push(this.fallbackModel);
    }

    let lastError = null;
    let sawQuotaError = false;
    const totalKeys = this.clients.length;

    for (let keyAttempt = 0; keyAttempt < totalKeys; keyAttempt += 1) {
      const activeKeyIdx = this.keyIndex;
      const activeClient = this.clients[activeKeyIdx];
      let keyHitQuota = false;

      for (let i = 0; i < models.length; i += 1) {
        const model = models[i];
        try {
          const parsed = await this.callModel(model, input, activeClient);
          const normalized = normalizeAuditResult(parsed, ad);
          return {
            ...normalized,
            gemini_audited: true,
            gemini_model: model,
          };
        } catch (err) {
          lastError = err;
          if (isRateLimitOrQuotaError(err)) {
            sawQuotaError = true;
            keyHitQuota = true;
          }
          // Automatically fall through to fallback model
        }
      }

      if (keyHitQuota && keyAttempt + 1 < totalKeys) {
        this.keyIndex = (activeKeyIdx + 1) % totalKeys;
        this.client = this.clients[this.keyIndex];
        this.logger?.log?.(
          `[Gemini] Key #${activeKeyIdx + 1}/${totalKeys} hit 429 quota; rotating to Key #${this.keyIndex + 1}/${totalKeys}...`,
        );
        continue;
      }

      break;
    }

    if (sawQuotaError) {
      throw new QuotaExhaustedError(
        `Gemini quota exhausted across ${totalKeys} key(s) and models [${models.join(', ')}]: ${lastError?.message || ''}`,
        lastError,
      );
    }

    throw lastError || new Error('Gemini audit failed');
  }
}
