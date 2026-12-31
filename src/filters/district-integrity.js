import { TAICHUNG_DISTRICTS, VALID_DISTRICT_VALUES } from '../config/constants.js';
import { formatTaipeiISO } from '../utils/time.js';
import {
  ALLOWED_SALES_AGENCIES_RE,
  PAGE_NAME_BROKER_RE,
  PERSONAL_BROKER_LICENSE_RE,
  isPureCommercialLeasingCopy,
} from './prefilter.js';

/**
 * Normalizes project names for exact alias matching without whitespace/punctuation noise.
 */
export function normalizeProjectKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s・‧·\-—_｜|／/「」『』【】()（）.。]/g, '');
}

/**
 * Verified physical construction-site districts for Taichung projects that were
 * previously mislabeled due to reception-hall addresses, cross-district school zones,
 * adjacent life-circle marketing copy, or multi-project page district inheritance.
 *
 * NOTE: Only assign `pageIds` when the Facebook page is strictly dedicated to that
 * single project (NEVER assign multi-project developer/agency pageIds like 寶輝建設,
 * 陸府建設, 同興協記建設, 海悅廣告, 樂居, 日興建設機構, 鈺陞建設, etc.).
 */
export const VERIFIED_PROJECT_DISTRICTS = Object.freeze([
  {
    canonicalName: '惠田好日子',
    district: '北屯區',
    matchNames: ['惠田好日子'],
    pageIds: ['996665746870924'],
    reason: '基地位於北屯區廍興公園／太原市醫特區；文案提及跨區新平國小雙語學區遭誤判為太平區',
  },
  {
    canonicalName: '綠美圖首席',
    district: '西屯區',
    matchNames: ['綠美圖首席', '文商15', '富華建設水湳新案'],
    pageIds: ['1460649353790339'],
    reason: '基地位於西屯區文商段15地號（中科路×經貿五路）；接待會館設於北屯區敦化路二段',
  },
  {
    canonicalName: '之序',
    district: '北屯區',
    matchNames: ['之序', '富華創新之序', '總太之序'],
    pageIds: ['109277855495848'],
    reason: '基地位於北屯區敦化路二段×經貿東路（水湳經貿園區北屯側）',
  },
  {
    canonicalName: '麗晨山哼歌',
    district: '南屯區',
    matchNames: ['麗晨山哼歌', '山哼歌'],
    pageIds: ['110930525308001'],
    reason: '基地位於南屯區大墩十二街、大昌街（五期重劃區大新段136地號）',
  },
  {
    canonicalName: '陸府續森',
    district: '西屯區',
    zoneFix: { replaceIfMatches: null, defaultZone: '單元二' },
    matchNames: ['陸府續森'],
    reason: '基地位於西屯區龍聖路99號（西屯單元二）；陸府美學總部位於南屯區',
  },
  {
    canonicalName: '國聚之尚',
    district: '南區',
    matchNames: ['國聚之尚'],
    pageIds: ['273286565862337'],
    reason: '基地位於南區建國北路一段141號旁／東興一街（十三期重劃區南區側）',
  },
  {
    canonicalName: '國聚之瑑',
    district: '北屯區',
    matchNames: ['國聚之瑑'],
    pageIds: ['275705402289136'],
    reason: '基地位於北屯區中平路（單元八／水湳經貿園區北屯側）',
  },
  {
    canonicalName: '曜精銳',
    district: '南區',
    zoneFix: { replaceIfMatches: /單元二/, to: '十三期重劃區' },
    matchNames: ['曜精銳'],
    pageIds: ['342425392291750'],
    reason: '基地位於南區大慶街二段9巷／復興北路567巷；接待中心位於南屯區單元二',
  },
  {
    canonicalName: '浩瀚光与玥',
    district: '南區',
    matchNames: ['浩瀚光与玥', '光与玥'],
    pageIds: ['1432417359954544'],
    reason: '基地位於南區東興三街、慶順路（十三期重劃區南區側）',
  },
  {
    canonicalName: '達麗創世紀',
    district: '北屯區',
    matchNames: ['達麗創世紀'],
    pageIds: ['114761473728422'],
    reason: '基地位於北屯區信平路120號（水湳經貿園區北屯側）',
  },
  {
    canonicalName: '長安大序',
    district: '北區',
    matchNames: ['長安大序'],
    reason: '基地位於北區忠明路、華富街口（忠明路298號）；建商公司位於西區中美街',
  },
  {
    canonicalName: '櫻花上河之櫻',
    district: '太平區',
    matchNames: ['櫻花上河之櫻', '上河之櫻'],
    pageIds: ['893339011005392'],
    reason: '基地位於太平區永祥街、太堤西路；文案提及大東區遭誤判為東區',
  },
  {
    canonicalName: '日升拾尚',
    district: '太平區',
    matchNames: ['日升拾尚'],
    reason: '基地位於太平區宜昌東路、仁和街33-1巷9弄；接待中心位於東區振興路',
  },
  {
    canonicalName: 'DE左岸',
    district: '中區',
    matchNames: ['DE左岸'],
    reason: '基地位於中區民權路180號；文案提及國美館生活圈遭誤判為西區',
  },
  {
    canonicalName: '梧同墅',
    district: '梧棲區',
    matchNames: ['梧同墅', '禾立興梧同墅'],
    pageIds: ['365302426672032'],
    reason: '基地位於梧棲區民和五街（南簡段315地號）',
  },
  {
    canonicalName: '亞昕鉑悅',
    district: '西屯區',
    matchNames: ['亞昕鉑悅', '亞昕THE ARC', '亞昕The Arc', '亞昕鉑悅THE ARC'],
    pageIds: ['931753740025664'],
    reason: '基地位於西屯區中科路、經貿五路；接待中心位於北屯區經貿路',
  },
  {
    canonicalName: '富宇玥和',
    district: '南區',
    matchNames: ['富宇玥和', '富宇南區新案'],
    pageIds: ['1061625463696253'],
    reason: '基地位於南區建成路、正氣街；文案提及國圖館特區遭誤判為西區',
  },
  {
    canonicalName: '御墅青安',
    district: '梧棲區',
    matchNames: ['御墅青安'],
    reason: '基地位於梧棲區中央路一段535-1號',
  },
  {
    canonicalName: '中山大道',
    district: '清水區',
    matchNames: ['中山大道', '御墅松韻', '御墅系列－中山大道', '御墅系列-中山大道'],
    reason: '基地位於清水區中山路近三田路',
  },
  {
    canonicalName: '富宇市政大道',
    district: '南屯區',
    zoneFix: { replaceIfMatches: /七期重劃區/, to: '新市政生活圈' },
    matchNames: ['富宇市政大道', '市政大道'],
    pageIds: ['1415650561630244'],
    reason: '基地位於南屯區忠勇路129之2號',
  },
  {
    canonicalName: '恆山千隅',
    district: '南區',
    matchNames: ['恆山千隅'],
    pageIds: ['978030375389244'],
    reason: '基地位於南區東興二街（十三期大慶段92地號）；接待會館位於西區存中街',
  },
  {
    canonicalName: '喬立IDO',
    district: '梧棲區',
    matchNames: ['喬立IDO', '喬立I DO'],
    pageIds: ['101830789136114'],
    reason: '基地位於梧棲區博愛路（南簡段343-1地號）',
  },
  {
    canonicalName: '君品8期',
    district: '大安區',
    matchNames: ['君品8期', '君品 8 期'],
    reason: '基地位於大安區松圳路×松七街口',
  },
  {
    canonicalName: '寶輝VILLAGE',
    district: '西屯區',
    zoneFix: { replaceIfMatches: /十一期重劃區/, to: '中科特區' },
    matchNames: ['寶輝VILLAGE'],
    reason: '基地位於西屯區福科路（中科特區）；寶輝建設另案寶輝PARK位於北屯區',
  },
  {
    canonicalName: '亞昕嶼森',
    district: '北屯區',
    matchNames: ['亞昕嶼森'],
    pageIds: ['105627322382596'],
    reason: '基地位於北屯區十四期重劃區，補齊全區/未指定廣告',
  },
  {
    canonicalName: '川平蘊川',
    district: '梧棲區',
    matchNames: ['川平蘊川'],
    pageIds: ['1431664510039614'],
    reason: '基地位於梧棲區中華路一段782巷；文案借名沙鹿車站生活圈',
  },
  {
    canonicalName: '富宇富嶼',
    district: '梧棲區',
    matchNames: ['富宇富嶼'],
    pageIds: ['260305260501112'],
    reason: '基地位於梧棲區興農路；文案主打沙鹿站前商圈',
  },
  {
    canonicalName: '德光捷境莊園',
    district: '梧棲區',
    matchNames: ['德光捷境莊園'],
    pageIds: ['1107002712487544'],
    reason: '基地位於梧棲區光明東街；接待中心位於沙鹿區',
  },
  {
    canonicalName: '佳鋐首耀',
    district: '梧棲區',
    matchNames: ['佳鋐首耀'],
    pageIds: ['1427558207115170'],
    reason: '基地位於梧棲區中華路二段155號；粉專命名借用沙鹿站前',
  },
  {
    canonicalName: '茂洋馥域',
    district: '龍井區',
    matchNames: ['茂洋馥域', '茂洋莊園級', '茂洋莊園級地標', '地標級莊園計畫'],
    pageIds: ['1272277702637419'],
    reason: '基地位於龍井區祥瑞街86巷（1610坪）；接待會館位於沙鹿區沙田路×天仁街',
  },
  {
    canonicalName: '富騰漾HOUSE',
    district: '龍井區',
    matchNames: ['富騰漾HOUSE', '漾HOUSE', '漾.HOUSE'],
    pageIds: ['448651958334291'],
    reason: '基地位於龍井區龍山街（龍山段183地號）；銷售中心設於沙鹿區屏西路290號',
  },
  {
    canonicalName: '御墅微風',
    district: '龍井區',
    matchNames: ['御墅微風'],
    pageIds: ['1259191573935735'],
    reason: '基地位於龍井區中社路（中社段1450地號）；文案主打新光田特區',
  },
  {
    canonicalName: '富宇大地',
    district: '龍井區',
    matchNames: ['富宇大地'],
    pageIds: ['100481699035850'],
    reason: '基地位於龍井區龍社路；文案主打新光田特區／沙鹿商圈',
  },
  {
    canonicalName: '大樁雍容',
    district: '龍井區',
    matchNames: ['大樁雍容'],
    pageIds: ['704051996132459'],
    reason: '基地位於龍井區沙田路六段東巷；文案主打新光田特區',
  },
  {
    canonicalName: '歐樂居',
    district: '清水區',
    matchNames: ['歐樂居'],
    pageIds: ['270200122835501'],
    reason: '基地位於清水區神清路（東山段1168地號）；文案主打台中機場門戶特區',
  },
  {
    canonicalName: '日興中港御園Ⅱ',
    district: '西屯區',
    matchNames: ['日興中港御園Ⅱ', '日興中港御園II', '日興中港御園2'],
    reason: '基地位於西屯區安和三街（單元一重劃區）',
  },
  {
    canonicalName: '鈺陞市政苑',
    district: '西屯區',
    matchNames: ['鈺陞市政苑'],
    reason: '基地位於西屯區市政路；接待會館位於南屯區楓樹東街521號',
  },
]);

/**
 * Targeted zone-label typo fixes where `district` is already verified correct.
 */
export const ZONE_TYPO_FIXES = Object.freeze([
  {
    matchNames: ['富宇13單新案', '富宇近13單新案'],
    pageIds: ['1235631516311494'],
    district: '北屯區',
    replaceIfMatches: /第十三期重劃區/,
    to: '單元十三',
  },
  {
    matchNames: ['映美墅', '蓉稼映美墅'],
    pageIds: ['388875075192728'],
    district: '太平區',
    replaceIfMatches: /十四期重劃區|14期重劃區/,
    to: '',
  },
  {
    matchNames: ['霧峰中正路電梯別墅新案'],
    district: '霧峰區',
    replaceIfMatches: /14期重劃區|十四期重劃區/,
    to: '中正路商圈',
  },
  {
    matchNames: ['誠居臻綻'],
    district: '清水區',
    replaceIfMatches: /后科生活圈/,
    to: '清水生活圈',
  },
]);

/**
 * Verified out-of-Taichung projects that leaked in via nationwide agency pages
 * (e.g. 海悅廣告 Hiyes.tw before it was reclassified as multi_city_developer).
 */
export const VERIFIED_OUTSIDE_TAICHUNG_PROJECTS = Object.freeze([
  {
    canonicalName: '達麗吾同',
    matchTerms: ['達麗吾同'],
    details: '新竹市東區忠孝路（非台中市建案）',
  },
  {
    canonicalName: '德億御邸',
    matchTerms: ['德億御邸'],
    details: '桃園市八德區茄苳路（非台中市建案）',
  },
  {
    canonicalName: '邦瓏雍玥',
    matchTerms: ['邦瓏雍玥'],
    details: '新北市新莊區天祥街（非台中市建案）',
  },
  {
    canonicalName: '忠泰築明',
    matchTerms: ['忠泰築明'],
    details: '新竹縣竹東鎮龍鳳路（非台中市建案）',
  },
  {
    canonicalName: '寶亞世界公舘',
    matchTerms: ['寶亞世界公舘', '寶亞世界公館'],
    details: '新北市中和區中和路（非台中市建案）',
  },
  {
    canonicalName: '宏築天玉街',
    matchTerms: ['宏築天玉街', '宏築天藴', '宏築天蘊'],
    details: '臺北市士林區天玉街（非台中市建案）',
  },
  {
    canonicalName: '寶石敦岳',
    matchTerms: ['寶石敦岳', '寶石3寶石敦岳'],
    details: '新北市三重區重新路五段（非台中市建案）',
  },
  {
    canonicalName: '鎮源寧境二期',
    matchTerms: ['新庄子商圈社區型透天案', '寧境二期'],
    pageIds: ['108556828133810'],
    details: '新竹縣新豐鄉振興街67巷19號／新庄子生活圈（鎮源建設，非台中市建案）',
  },
]);

/**
 * Known non-project / personal-broker / pure-leasing / outside-Taichung pages that must be
 * downgraded to `rejected` and purged from `web/data/ads.json`.
 */
export const KNOWN_REJECTED_PAGE_IDS = new Set([
  '105155568812472', // 專營台中〡曾小語房地產 (personal resale agent)
  '110759298598492', // 幸福地產安定您心 (personal resale agent)
  '102575408767369', // 蝦爸私房室 (KOL commentary essay)
  '809206472266175', // 富旺F Plaza森活廣場 台中高鐵站前 (mall tenant leasing)
  '113135084697819', // STARUP台中國際新創商辦 (pure office rental)
  '108556828133810', // 鎮源建設有限公司 (Hsinchu Xinfeng 寧境二期)
]);

/**
 * Portal self-promotion aggregator ads (does NOT reject the multi_city_developer portal page itself).
 */
export const PORTAL_SELF_PROMO_RE = /^(?:房地王(?:平台)?(?:台中)?(?:建案聚合|聚合建案|新案總覽))$/i;

/**
 * Known local multi-project developer/agency/media pages that must never inherit
 * a single hardcoded `district` or `project_name` in `data/pages.json`.
 */
export const KNOWN_MULTI_PROJECT_PAGE_IDS = new Set([
  '102497931455630', // 惠信建設
  '2191547097738803', // 寶輝建設
  '792830314066655', // 同興協記建設
  '111260700295575', // EG Taichung 宜居台中
  '102559742331728', // 艾德霍客行銷 Adholic
  '167001190777980', // 新厝建案資訊分享
  '103106988282655', // 地產達人秀
  '1130824256966644', // 陸府建設 Live Forever
  '388875075192728', // 蓉稼機構．家羽建設
  '1736083733317115', // 葫蘆墩建設機構
  '108317004359321', // 御墅家系列
  '1435761083213974', // 鴻山建築機構
  '1563850540590712', // 圓堡建設股份有限公司
  '104871224919951', // 禹田禾建設
  '106749125208959', // 新竣建設有限公司
  '319008651857658', // 允將建設
  '565141056682050', // 誠居建設股份有限公司
  '101726758050335', // 奧丽富建設
  '849539298502357', // 裕盛建築團隊
  '103663479342858', // 永尚建設
  '100989925741078', // 宏泉建設
  '321864458575777', // 永大興建設
  '105296111417999', // 長安建設
]);

/**
 * Strict redevelopment-zone -> allowed district rules for advisory warnings.
 * Only checked when the zone label does NOT contain loose marketing qualifiers
 * like 生活圈 / 近 / 鄰 / 旁 / 轉個彎.
 */
export const STRICT_ZONE_DISTRICT_RULES = Object.freeze([
  { re: /(?:十四期|14期)(?:重劃區)?/, allowed: ['北屯區'], label: '十四期重劃區' },
  { re: /(?:機捷特區|單元十二|單元12|單元十三|單元13|廍子|太原市醫)/, allowed: ['北屯區'], label: '北屯專屬重劃區' },
  { re: /單元[一1](?!\d)/, allowed: ['西屯區'], label: '單元一重劃區' },
  { re: /(?:單元三|單元3|單元四|單元4|單元五|單元5|八期重劃區|8期重劃區)/, allowed: ['南屯區'], label: '南屯專屬重劃區' },
  { re: /(?:十二期|12期)(?:重劃區)?/, allowed: ['西屯區'], label: '十二期重劃區' },
  { re: /(?:十三期|13期)(?:重劃區)?/, allowed: ['南屯區', '南區'], label: '十三期重劃區' },
  { re: /(?:單元二|單元2|七期重劃區|7期重劃區)/, allowed: ['西屯區', '南屯區'], label: '七期/單元二' },
  { re: /水湳經貿園區/, allowed: ['西屯區', '北屯區'], label: '水湳經貿園區' },
  { re: /烏日高鐵特區/, allowed: ['烏日區'], label: '烏日高鐵特區' },
]);

const PROJECT_DISTRICT_PREFIX_RE =
  /^(北屯|西屯|南屯|太平|大里|霧峰|烏日|豐原|后里|石岡|東勢|和平|新社|潭子|大雅|神岡|大肚|沙鹿|龍井|梧棲|清水|大甲|外埔)(?:區)?/;

const LOOSE_ZONE_QUALIFIER_RE = /生活圈|近|鄰|旁|轉個彎|跨/;
const RECEPTION_CLAUSE_RE = /(?:接待會館|接待中心|賞屋中心|賞屋會館|禮賓會館|行銷中心|總部)/;
const DISTRICT_CAPTURE_PATTERN =
  '(中區|東區|南區|西區|北區|(?:北屯|西屯|南屯|太平|大里|霧峰|烏日|豐原|后里|石岡|東勢|和平|新社|潭子|大雅|神岡|大肚|沙鹿|龍井|梧棲|清水|大甲|外埔|大安)區)';
const EXPLICIT_SITE_ADDRESS_RE = new RegExp(
  `(?:基地(?:位置|位址|坐落|座落|位於|地址)|建案(?:位置|地址)|建築基地)[^\\n。；，,]{0,16}?(?:台|臺)?中?市?${DISTRICT_CAPTURE_PATTERN}`,
);
const RECEPTION_DISTRICT_RE = new RegExp(
  `(?:接待會館|接待中心|賞屋中心|賞屋會館|禮賓會館|行銷中心|總部)[^\\n。；]{0,20}?(?:台|臺)?中?市?${DISTRICT_CAPTURE_PATTERN}`,
  'g',
);
const ANY_TAICHUNG_DISTRICT_RE = new RegExp(DISTRICT_CAPTURE_PATTERN, 'g');
const GENERIC_PROJECT_NAME_RE =
  /(?:精選新案|指標新案|新建案|預售新案|預售案|新案|透天案|別墅案|聚合|總覽|品牌形象|品牌活動|未指定|水湳首席)$/i;
const GENERIC_PROJECT_PREFIX_RE = /^(?:未指定|未知|台中)/;

const VERIFIED_NAME_MAP = new Map();
const VERIFIED_PAGE_MAP = new Map();
for (const rule of VERIFIED_PROJECT_DISTRICTS) {
  for (const name of rule.matchNames || []) {
    VERIFIED_NAME_MAP.set(normalizeProjectKey(name), rule);
  }
  for (const pid of rule.pageIds || []) {
    VERIFIED_PAGE_MAP.set(String(pid), rule);
  }
}

/**
 * Returns true if `name` is a generic bucket label rather than a specific project name.
 */
export function isGenericProjectName(name) {
  const raw = String(name || '').trim();
  if (raw.length < 2) return true;
  return GENERIC_PROJECT_NAME_RE.test(raw) || GENERIC_PROJECT_PREFIX_RE.test(raw);
}

/**
 * Checks whether an ad matches a verified outside-Taichung leaked project.
 */
export function matchVerifiedOutsideTaichungProject(ad) {
  const pageId = String(ad?.page_id || '').trim();
  const projKey = normalizeProjectKey(ad?.project_name || '');
  const bodyKey = normalizeProjectKey(`${ad?.body || ''} ${ad?.link_title || ''}`);
  for (const entry of VERIFIED_OUTSIDE_TAICHUNG_PROJECTS) {
    if (pageId && (entry.pageIds || []).map(String).includes(pageId)) {
      return entry;
    }
    for (const term of entry.matchTerms || []) {
      const termKey = normalizeProjectKey(term);
      if (!termKey) continue;
      if (projKey === termKey || (projKey && projKey.includes(termKey)) || (bodyKey && bodyKey.includes(termKey))) {
        return entry;
      }
    }
  }
  return null;
}

/**
 * Detects published-ad gatekeeper violations that daily audit and publish guards must block:
 * rejected pages, personal resale brokers, individual agent registration numbers, pure
 * commercial mall/office leasing, and portal self-promo aggregator ads.
 */
export function matchPublishedGatekeeperViolation(ad, pagesMap = {}) {
  const pageId = String(ad?.page_id || '').trim();
  const pageName = String(ad?.page_name || '').trim();
  const pageRec = pageId ? pagesMap?.[pageId] : null;
  if (pageRec?.category === 'rejected' || (pageId && KNOWN_REJECTED_PAGE_IDS.has(pageId))) {
    return {
      reason: 'rejected_page',
      details: `Page ${pageId || '(unknown)'} (${pageRec?.page_name || pageName}) is rejected`,
    };
  }

  const isAllowed =
    ALLOWED_SALES_AGENCIES_RE.test(pageName) || /信義代銷/.test(pageName);
  if (pageName && !isAllowed && PAGE_NAME_BROKER_RE.test(pageName)) {
    const match = pageName.match(PAGE_NAME_BROKER_RE);
    return {
      reason: 'resale_broker_chain',
      details: `page_name "${pageName}" matched broker/non-project pattern "${match?.[0] || ''}"`,
    };
  }

  const copyText = [
    ad?.body,
    ad?.link_title,
    ad?.link_caption,
    ad?.link_description,
  ]
    .filter(Boolean)
    .join('\n');

  if (copyText && PERSONAL_BROKER_LICENSE_RE.test(copyText)) {
    return {
      reason: 'resale_property',
      details: 'Matched individual real-estate agent registration number ((NNN)登字第...號)',
    };
  }

  if (copyText && isPureCommercialLeasingCopy(copyText)) {
    return {
      reason: 'non_real_estate_leasing',
      details: 'Matched pure commercial mall/office leasing copy without residential/building sale intent',
    };
  }

  const projName = String(ad?.project_name || '').trim();
  if (projName && PORTAL_SELF_PROMO_RE.test(projName)) {
    return {
      reason: 'non_real_estate_portal_promo',
      details: `Matched portal self-promotion aggregator ad "${projName}"`,
    };
  }

  return null;
}

/**
 * Finds a verified Taichung project district override rule matching the ad.
 */
export function matchVerifiedProjectDistrict(ad) {
  const projKey = normalizeProjectKey(ad?.project_name || '');
  if (projKey && VERIFIED_NAME_MAP.has(projKey)) {
    return VERIFIED_NAME_MAP.get(projKey);
  }
  const pageId = String(ad?.page_id || '').trim();
  if (pageId && VERIFIED_PAGE_MAP.has(pageId)) {
    return VERIFIED_PAGE_MAP.get(pageId);
  }
  return null;
}

/**
 * Extracts an explicit physical construction-site Taichung district from ad text,
 * strictly skipping reception-hall / sales-center / headquarters clauses.
 */
export function extractExplicitSiteDistrict(ad) {
  const combined = [ad?.body, ad?.link_title, ad?.link_description].filter(Boolean).join('\n');
  if (!combined) return null;

  const clauses = combined.split(/[。；\n|｜/／]+/);
  for (const clause of clauses) {
    if (!clause || RECEPTION_CLAUSE_RE.test(clause)) continue;
    const match = clause.match(EXPLICIT_SITE_ADDRESS_RE);
    if (match && TAICHUNG_DISTRICTS.includes(match[1])) {
      return match[1];
    }
  }
  return null;
}

/**
 * Surgically updates an old district name inside `ai_summary` when a district correction occurs.
 */
export function repairSummaryDistrict(aiSummary, oldDistrict, newDistrict) {
  const summary = String(aiSummary || '');
  if (!summary || !oldDistrict || !newDistrict || oldDistrict === '全區/未指定' || oldDistrict === newDistrict) {
    return summary;
  }
  const escaped = oldDistrict.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(臺中市|台中市|台中|臺中|位於|坐落於|坐落|座落於|座落|地處)(${escaped})`, 'g');
  return summary.replace(re, `$1${newDistrict}`);
}

/**
 * Reconciles a single ad against verified outside-Taichung blocklists, verified Taichung
 * project district overrides, zone typo fixes, and explicit site-address declarations.
 */
export function reconcileAdDistrict(ad) {
  const outsideMatch = matchVerifiedOutsideTaichungProject(ad);
  if (outsideMatch) {
    return {
      blocked: true,
      changed: false,
      reason: 'outside_taichung',
      details: `Verified outside-Taichung project "${outsideMatch.canonicalName}": ${outsideMatch.details}`,
      ad,
      changes: [],
    };
  }

  let nextAd = ad;
  const changes = [];
  const applyPatch = (patch, msg) => {
    if (nextAd === ad) nextAd = { ...ad };
    Object.assign(nextAd, patch);
    changes.push(msg);
  };

  const verifiedRule = matchVerifiedProjectDistrict(ad);
  if (verifiedRule) {
    if (nextAd.district !== verifiedRule.district) {
      const oldDistrict = nextAd.district;
      const nextSummary = repairSummaryDistrict(nextAd.ai_summary, oldDistrict, verifiedRule.district);
      const patch = { district: verifiedRule.district };
      if (nextSummary !== (nextAd.ai_summary || '')) {
        patch.ai_summary = nextSummary;
      }
      applyPatch(patch, `district ${oldDistrict || '(empty)'} -> ${verifiedRule.district} (${verifiedRule.canonicalName})`);
    }
    if (verifiedRule.zoneFix) {
      const curZone = String(nextAd.zone || '').trim();
      if (verifiedRule.zoneFix.replaceIfMatches && verifiedRule.zoneFix.replaceIfMatches.test(curZone)) {
        applyPatch({ zone: verifiedRule.zoneFix.to }, `zone "${curZone}" -> "${verifiedRule.zoneFix.to}" (${verifiedRule.canonicalName})`);
      } else if (!curZone && verifiedRule.zoneFix.defaultZone) {
        applyPatch({ zone: verifiedRule.zoneFix.defaultZone }, `zone "" -> "${verifiedRule.zoneFix.defaultZone}" (${verifiedRule.canonicalName})`);
      }
    }
  } else {
    const explicitDistrict = extractExplicitSiteDistrict(ad);
    if (explicitDistrict && nextAd.district !== explicitDistrict) {
      const oldDistrict = nextAd.district;
      const nextSummary = repairSummaryDistrict(nextAd.ai_summary, oldDistrict, explicitDistrict);
      const patch = { district: explicitDistrict };
      if (nextSummary !== (nextAd.ai_summary || '')) {
        patch.ai_summary = nextSummary;
      }
      applyPatch(patch, `district ${oldDistrict || '(empty)'} -> ${explicitDistrict} (explicit site address)`);
    }
  }

  // Targeted zone typo fixes when district is already verified correct
  const projKey = normalizeProjectKey(nextAd.project_name || '');
  const pageId = String(nextAd.page_id || '').trim();
  for (const typo of ZONE_TYPO_FIXES) {
    const nameMatched = (typo.matchNames || []).some((n) => normalizeProjectKey(n) === projKey);
    const pageMatched = (typo.pageIds || []).includes(pageId);
    if (!nameMatched && !pageMatched) continue;
    if (typo.district && nextAd.district !== typo.district) continue;
    const curZone = String(nextAd.zone || '').trim();
    if (typo.replaceIfMatches.test(curZone)) {
      applyPatch({ zone: typo.to }, `zone "${curZone}" -> "${typo.to}" (${nextAd.project_name || pageId})`);
    }
  }

  // Targeted project_name contradiction fix (e.g. ad 1714880770286751 stamped 豐原精選新案 for 北屯好市多案)
  if (
    String(nextAd.ad_archive_id || '') === '1714880770286751' ||
    (nextAd.project_name === '豐原精選新案' &&
      nextAd.district === '北屯區' &&
      /北屯/.test(nextAd.body || ''))
  ) {
    applyPatch(
      { project_name: '北屯好市多新案' },
      `project_name "${nextAd.project_name}" -> "北屯好市多新案" (contradicted 北屯區 copy)`,
    );
  }

  return {
    blocked: false,
    changed: changes.length > 0,
    ad: nextAd,
    changes,
  };
}

function getUnanimousConcreteDistrict(list) {
  const concrete = new Set(
    (list || [])
      .map((a) => a?.district)
      .filter((d) => d && d !== '全區/未指定' && TAICHUNG_DISTRICTS.includes(d)),
  );
  return concrete.size === 1 ? [...concrete][0] : null;
}

/**
 * Full-dataset district & gatekeeper integrity audit and optional auto-remediation (`--fix`).
 */
export function auditAndFixDistrictIntegrity({ ads = [], pagesState = { pages: {} }, rejectedState = { rejected: {} }, fix = false } = {}) {
  const nowIso = formatTaipeiISO();
  let workingAds = Array.isArray(ads) ? [...ads] : [];
  let adsChanged = false;
  let pagesChanged = false;
  let rejectedChanged = false;
  let purgedOutsideTaichung = 0;
  let purgedGatekeeperAds = 0;
  let downgradedPages = 0;
  let fixedAds = 0;
  let fixedPages = 0;

  if (fix) {
    // 0. Downgrade known rejected/broker/leasing/outside-Taichung pages BEFORE purging ads
    for (const [pid, pageRec] of Object.entries(pagesState?.pages || {})) {
      if (!pageRec || typeof pageRec !== 'object' || pageRec.category === 'rejected') continue;
      const pName = String(pageRec.page_name || '').trim();
      const isAllowed =
        ALLOWED_SALES_AGENCIES_RE.test(pName) || /信義代銷/.test(pName);
      const isBrokerName = Boolean(pName) && !isAllowed && PAGE_NAME_BROKER_RE.test(pName);
      if (KNOWN_REJECTED_PAGE_IDS.has(String(pid)) || isBrokerName) {
        pageRec.category = 'rejected';
        pageRec.updated_at = nowIso;
        pagesChanged = true;
        downgradedPages += 1;
        fixedPages += 1;
      }
    }

    // 1. Reconcile verified outside-Taichung leaks, gatekeeper violations (rejected pages / broker /
    //    personal agent license / pure leasing / portal promo), verified overrides, explicit site
    //    addresses, and zone typos.
    const pagesMap = pagesState?.pages || {};
    const keptAds = [];
    for (const ad of workingAds) {
      const result = reconcileAdDistrict(ad);
      if (result.blocked) {
        const adId = String(ad.ad_archive_id || '');
        if (adId && rejectedState?.rejected) {
          rejectedState.rejected[adId] = {
            ad_archive_id: adId,
            reason: result.reason,
            details: result.details,
            page_id: String(ad.page_id || ''),
            page_name: ad.page_name || '',
            source: 'district_integrity_audit',
            rejected_at: nowIso,
          };
          rejectedChanged = true;
        }
        adsChanged = true;
        purgedOutsideTaichung += 1;
        continue;
      }

      const violation = matchPublishedGatekeeperViolation(result.ad, pagesMap);
      if (violation) {
        const adId = String(ad.ad_archive_id || '');
        if (adId && rejectedState?.rejected) {
          rejectedState.rejected[adId] = {
            ad_archive_id: adId,
            reason: violation.reason,
            details: violation.details,
            page_id: String(ad.page_id || ''),
            page_name: ad.page_name || '',
            source: 'published_gatekeeper_audit',
            rejected_at: nowIso,
          };
          rejectedChanged = true;
        }
        adsChanged = true;
        purgedGatekeeperAds += 1;
        continue;
      }

      if (result.changed) {
        adsChanged = true;
        fixedAds += 1;
      }
      keptAds.push(result.ad);
    }
    workingAds = keptAds;

    // 2. Backfill 全區/未指定 ads when exact same non-generic project_name has a unanimous single concrete district
    const concreteByProject = new Map();
    for (const ad of workingAds) {
      if (isGenericProjectName(ad.project_name)) continue;
      if (!ad.district || ad.district === '全區/未指定' || !TAICHUNG_DISTRICTS.includes(ad.district)) continue;
      const key = normalizeProjectKey(ad.project_name);
      if (!concreteByProject.has(key)) concreteByProject.set(key, new Set());
      concreteByProject.get(key).add(ad.district);
    }
    workingAds = workingAds.map((ad) => {
      if (ad.district !== '全區/未指定' || isGenericProjectName(ad.project_name)) return ad;
      const key = normalizeProjectKey(ad.project_name);
      const distSet = concreteByProject.get(key);
      if (distSet && distSet.size === 1) {
        const pageRec = pagesState?.pages?.[String(ad.page_id || '')];
        if (!pageRec || pageRec.category === 'taichung_project' || matchVerifiedProjectDistrict(ad)) {
          const targetDistrict = [...distSet][0];
          adsChanged = true;
          fixedAds += 1;
          return { ...ad, district: targetDistrict };
        }
      }
      return ad;
    });

    // 3. Sanitize and sync pagesState.pages
    const adsByPage = new Map();
    for (const ad of workingAds) {
      const pid = String(ad.page_id || '');
      if (!pid) continue;
      if (!adsByPage.has(pid)) adsByPage.set(pid, []);
      adsByPage.get(pid).push(ad);
    }

    for (const [pid, pageRec] of Object.entries(pagesState?.pages || {})) {
      if (!pageRec || typeof pageRec !== 'object') continue;
      let dirty = false;

      if (pageRec.category === 'multi_city_developer') {
        if (pageRec.project_name || pageRec.district || pageRec.zone) {
          pageRec.project_name = '';
          pageRec.district = '';
          pageRec.zone = '';
          dirty = true;
        }
      } else if (pageRec.category === 'taichung_project') {
        const pageAds = adsByPage.get(pid) || [];
        const concreteDists = new Set(
          pageAds.map((a) => a.district).filter((d) => d && d !== '全區/未指定' && TAICHUNG_DISTRICTS.includes(d)),
        );
        const concreteProjects = new Set(
          pageAds.filter((a) => !isGenericProjectName(a.project_name)).map((a) => normalizeProjectKey(a.project_name)),
        );
        const isMultiProject =
          KNOWN_MULTI_PROJECT_PAGE_IDS.has(pid) ||
          pageRec.multi_project === true ||
          (concreteDists.size >= 2 && concreteProjects.size >= 2);

        if (isMultiProject) {
          if (pageRec.multi_project !== true || pageRec.project_name || pageRec.district || pageRec.zone) {
            pageRec.multi_project = true;
            pageRec.project_name = '';
            pageRec.district = '';
            pageRec.zone = '';
            dirty = true;
          }
        } else {
          const unanimousDistrict = getUnanimousConcreteDistrict(pageAds);
          if (unanimousDistrict && pageRec.district !== unanimousDistrict) {
            pageRec.district = unanimousDistrict;
            dirty = true;
          }
        }
      }

      if (dirty) {
        pageRec.updated_at = nowIso;
        pagesChanged = true;
        fixedPages += 1;
      }
    }
  }

  // Always evaluate hard integrity issues & advisory warnings on resulting workingAds
  const hardIssues = [];
  const warnings = [];
  const projectDistCounts = new Map();
  const projectCanonicalName = new Map();
  const pagesMap = pagesState?.pages || {};

  for (const ad of workingAds) {
    const adId = ad.ad_archive_id || '(unknown)';
    const outsideMatch = matchVerifiedOutsideTaichungProject(ad);
    if (outsideMatch) {
      hardIssues.push(`Ad ${adId} is verified outside-Taichung project "${outsideMatch.canonicalName}" (${outsideMatch.details})`);
      continue;
    }

    const violation = matchPublishedGatekeeperViolation(ad, pagesMap);
    if (violation) {
      hardIssues.push(
        `Ad ${adId} (${ad.project_name || ad.page_name || 'unnamed'}) failed gatekeeper [${violation.reason}]: ${violation.details}`,
      );
      continue;
    }

    const verifiedRule = matchVerifiedProjectDistrict(ad);
    if (verifiedRule && ad.district !== verifiedRule.district) {
      hardIssues.push(
        `Ad ${adId} (${verifiedRule.canonicalName}) district "${ad.district}" != verified "${verifiedRule.district}"`,
      );
    }

    const explicitDistrict = extractExplicitSiteDistrict(ad);
    if (!verifiedRule && explicitDistrict && ad.district !== explicitDistrict) {
      hardIssues.push(
        `Ad ${adId} (${ad.project_name || ad.page_name || 'unnamed'}) district "${ad.district}" contradicts explicit site address "${explicitDistrict}"`,
      );
    }

    const prefixMatch = String(ad.project_name || '').trim().match(PROJECT_DISTRICT_PREFIX_RE);
    if (
      prefixMatch &&
      ad.district &&
      ad.district !== '全區/未指定' &&
      `${prefixMatch[1]}區` !== ad.district
    ) {
      hardIssues.push(
        `Ad ${adId} project_name "${ad.project_name}" implies "${prefixMatch[1]}區" but district is "${ad.district}"`,
      );
    }

    if (!isGenericProjectName(ad.project_name) && ad.district && ad.district !== '全區/未指定' && VALID_DISTRICT_VALUES.includes(ad.district)) {
      const pKey = normalizeProjectKey(ad.project_name);
      if (!projectDistCounts.has(pKey)) {
        projectDistCounts.set(pKey, new Map());
        projectCanonicalName.set(pKey, ad.project_name);
      }
      const dMap = projectDistCounts.get(pKey);
      dMap.set(ad.district, (dMap.get(ad.district) || 0) + 1);
    }

    // Advisory warning 1: strict zone <-> district anomaly (only when zone has no loose qualifier)
    const zone = String(ad.zone || '').trim();
    if (zone && !LOOSE_ZONE_QUALIFIER_RE.test(zone) && ad.district && ad.district !== '全區/未指定') {
      for (const rule of STRICT_ZONE_DISTRICT_RULES) {
        if (rule.re.test(zone) && !rule.allowed.includes(ad.district)) {
          warnings.push(
            `[Zone] Ad ${adId} (${ad.project_name || ad.page_name}): zone="${zone}" paired with district="${ad.district}" (expected ${rule.allowed.join('/')})`,
          );
          break;
        }
      }
    }

    // Advisory warning 2: active reception-hall trap risk (skip verified projects)
    if (ad.status === 'active' && !verifiedRule && ad.district && ad.district !== '全區/未指定') {
      const text = [ad.body, ad.link_title, ad.link_description].filter(Boolean).join('\n');
      if (text && !extractExplicitSiteDistrict(ad)) {
        RECEPTION_DISTRICT_RE.lastIndex = 0;
        const recDists = new Set();
        let m;
        while ((m = RECEPTION_DISTRICT_RE.exec(text)) !== null) {
          if (TAICHUNG_DISTRICTS.includes(m[1])) recDists.add(m[1]);
        }
        if (recDists.has(ad.district)) {
          ANY_TAICHUNG_DISTRICT_RE.lastIndex = 0;
          const otherDists = new Set();
          while ((m = ANY_TAICHUNG_DISTRICT_RE.exec(text)) !== null) {
            if (m[1] !== ad.district && TAICHUNG_DISTRICTS.includes(m[1])) otherDists.add(m[1]);
          }
          if (otherDists.size > 0) {
            warnings.push(
              `[ReceptionRisk] Ad ${adId} (${ad.project_name || ad.page_name}): district="${ad.district}" matches reception hall while copy also mentions ${[...otherDists].join('/')}`,
            );
          }
        }
      }
    }
  }

  // Same non-generic project with >= 2 conflicting concrete districts
  for (const [pKey, dMap] of projectDistCounts.entries()) {
    if (dMap.size >= 2) {
      const breakdown = [...dMap.entries()].map(([d, c]) => `${d}(${c})`).join(', ');
      hardIssues.push(`Project "${projectCanonicalName.get(pKey)}" has conflicting districts: ${breakdown}`);
    }
  }

  return {
    ads: workingAds,
    adsChanged,
    pagesChanged,
    rejectedChanged,
    purgedAds: purgedOutsideTaichung + purgedGatekeeperAds,
    purgedOutsideTaichung,
    purgedGatekeeperAds,
    downgradedPages,
    fixedAds,
    fixedPages,
    hardIssues,
    warnings,
  };
}
