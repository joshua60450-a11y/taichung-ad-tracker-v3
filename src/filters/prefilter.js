import { TAICHUNG_DISTRICTS, TAICHUNG_ZONES } from '../config/constants.js';
import { extractTaiwanLandlines, normalizeForMatch } from '../utils/text.js';

/**
 * Zero False-Positive Pre-Filter for Taichung New Housing Meta Ads.
 *
 * CRITICAL INVARIANTS:
 * 1. Non-real-estate industry blacklist ONLY scans `page_name` — NEVER scans `link_title`,
 *    `body`, `caption`, or carousel cards (protects "買房送裝潢", "大客餐廳", 健身房, 瑜伽,
 *    身心靈, 廚具, 家具, 診所, 補習班, 咖啡廳 as housing amenities/lifestyle copy).
 * 2. Distinguishes 「信義代銷」(ALLOW) vs 「信義房屋」(EXCLUDE).
 * 3. Outer-county matcher strictly FORBIDS colliding bare words:
 *    新市, 新屋, 文山, 副都心, 三重, 平實, 大安.
 * 4. Catches "15分鐘到台中高鐵" outer-county commute-bait ads (彰化/南投/苗栗/竹北/青埔).
 * 5. Catches secondary/resale homes, individual brokers, and overseas real-estate seminars
 *    even when held in Taichung hotels (李方艾美 / 林酒店 / 長榮桂冠 / 裕元 / 日月千禧).
 */

/**
 * Explicitly allowed developer / primary sales-agency brand patterns.
 * Crucially includes 「信義代銷」 so it is NEVER confused with 「信義房屋」.
 */
export const ALLOWED_SALES_AGENCIES_RE =
  /信義代銷|海悅國際|海悅廣告|海悅代銷|甲山林|新聯陽|創意家|萬群地產|上揚國際|聯碩地產|華磐國際|圓石灘|敦璟|大橘代銷|寶佳|興富發|聯聚|寶輝|由鉅|龍寶|精銳|雙橡園|惠宇|富宇|豐邑|總太|富華創新|國泰建設|遠雄|長虹|冠德|潤泰|華固|達麗|順天建設|陸府|久樘|鉅虹|坤悅|漢宇|大城|櫻花建設|登陽|勝美|勝華|恆山|茂居|勤美|聚合發|親家|澄石|允將|時代建設|慶仁|理仁|德鑫|亞昕|皇普|麗寶|宏普|新潤|太子建設|鄉林/i;

/**
 * Industry blacklist — MUST ONLY BE EVALUATED AGAINST `page_name`!
 */
export const PAGE_NAME_INDUSTRY_BLACKLIST_RE = new RegExp(
  [
    // Interior / furniture / kitchenware / home goods (page_name only!)
    '室內設計', '空間設計', '裝潢設計', '裝修工程', '統包工程', '系統櫃', '系統家具',
    '廚具', '櫥櫃', '衛浴設備', '家具', '傢俱', '沙發工廠', '名床', '床墊', '窗簾', '木地板', '燈飾', '軟裝設計',
    // Fitness / yoga / wellness / spiritual (page_name only!)
    '健身房', '健身俱樂部', '健身工作室', '運動中心', '體適能', '瑜珈', '瑜伽', '皮拉提斯', '拳擊館',
    '身心靈', '靈性療癒', '能量療癒', '頌缽', '塔羅', '占卜', '命理', '紫微', '算命',
    // Medical / beauty / clinics (page_name only!)
    '診所', '醫美', '美學診所', '牙醫', '牙科', '中醫', '皮膚科', '眼科', '復健科', '骨科', '婦產科', '藥局',
    '美甲', '美睫', '霧眉', '美容工作室', '美髮', '髮廊', '沙龍', 'SPA會館', '足體養生', '按摩館', '整復推拿', '物理治療所',
    // Cram schools / tutoring / education (page_name only!)
    '補習班', '文理補習', '安親班', '課輔班', '美語教室', '才藝班', '幼兒園', '托嬰中心', '駕訓班',
    // Dining / cafes / retail (page_name only!)
    '咖啡廳', '咖啡館', '咖啡烘焙', '早午餐', '火鍋店', '燒肉店', '餐酒館', '義式餐廳', '日式料理', '餐廳', '烘焙坊', '甜點店', '手搖飲',
    // Hotels (exclude hotel pages, but not 飯店宅 / 飯店式住宅)
    '(?:大飯店|商旅|文旅|行旅|民宿|渡假村|溫泉會館)(?!宅|寓|住宅)',
    // E-commerce / retail / supplements / food / drama / finance / education / hardware (page_name only!)
    '購物', '商城', '專櫃', 'Shopee', 'PChome', 'momo', 'Coupang', '酷澎', '收納用品', '鞋屋',
    'Drama', 'minidrama', 'Novel', '影業', '華納', '電影', '唱片',
    '生技', '保健', '藥妝', '美妝', '保養', '人蔘', '正官庄', '杏輝', '娘家', '產後護理',
    '食品', '茶葉', '製茶廠', '伴手禮', '食堂', '零食', '團購',
    '教育集團', '線上課程', '語言中心', '精密科技', '五金', '塗料', '搬家', '清潔公司',
    // Automotive / finance / securities / novels / gaming / legal / pets / travel (page_name only!)
    '汽車美容', '中古車', '二手車', '車業', '機車行', '輪胎館',
    '證券', '期貨', '投顧', '投信', '基金', '理財', '股票', 'ETF', '人壽', '保險經紀', '產險', '貸款', '代書貸款', '當舖', '融資', '銀行(?!旁|對面)',
    '開運', '風水', '樂活家族',
    '小說館', '小說', '書城', '漫畫', '手遊', '遊戲', '博弈',
    '律師事務所', '會計師事務所', '婚紗攝影', '寵物美容', '動物醫院', '獸醫院', '旅行社',
    // Additional non-housing pages caught in Discovery pending backlog (page_name only!)
    '眼鏡', '鍋物', '鐵板燒', '經銷商', '家居', '北歐美學', '系統設計', '整形外科', '商務中心',
    '瑪莎拉蒂', 'Maserati', '遠雄廣場', '統領廣場', '購物廣場', '百貨廣場', '廣場台中店',
    '\\bspa\\b', '養生館', '旅遊', '假期', 'Traveling', '遊學', '車體包膜', '汽車包膜', '方向盤',
    '新聞雲', '新聞台', '新聞網', '髮型師', '燙髮', '染髮', '蟲害', '除蟲', '病媒防治',
    '保險好管家', '醫院', '健康管理中心', '健檢中心', '潛水', '浮潛', '淋浴拉門', '玻璃工程',
    '職業工會', '紗窗', '能量屋',
    // Wave 1 zero-collision non-housing patterns from pending.json audit (page_name only!)
    '\\bDesign\\b', '設計裝修', '室內裝修', '裝修設計', '國際設計', '設計事務所',
    '望高莊園', '房產俱樂部', 'Nagaileben', '日商永井', '梨寶Leeboa', '系排培力', '薇薇weiisly',
    '木工', '製鋁', '傢飾', '家事管理', '電子鎖', '居家先生', '組合屋',
    '汽車', '車體護理', '隔熱紙', '制震桿', '機場接送', '太古福斯', '\\bSubaru\\b', '\\bHyundai\\b',
    '婚紗', '\\bWedding\\b', '喜餅', '宴會廳', '羊肉爐', '鹹水雞', '製麵', '露營', 'glamping', '氣球',
    '美學中心', '綜合美體', '健康管理機構', '培訓機構', '格鬥', '滑雪', '游泳', '鐘錶', '洋服', '\\bTailor\\b',
    '書局', '公職', '長榮航空', 'Cathay Pacific', '數位多媒體', '法律協會', '沐夏會館', 'FunNow',
  ].join('|'),
  'i',
);

/**
 * Corporate/group-level nationwide developer or agency page names that run ads across multiple cities.
 * Intentionally matches ONLY corporate/brand-level page names (e.g. "遠雄房地產", "興富發建設", "信義代銷"),
 * and NEVER matches single Taichung project pages (e.g. "遠雄洄山行", "大陸建設・豐蒔", "亞昕嶼森").
 */
const MULTI_CITY_CORPORATE_PATTERNS = [
  /^遠雄(?:房地產|建設|企業團|集團)$/i,
  /^興富發(?:建設|集團)?$/i,
  /^國泰建設$/i,
  /^寶佳(?:機構|建設)?$/i,
  /^長虹建設$/i,
  /^冠德建設$/i,
  /^潤泰(?:創新|建設|集團)$/i,
  /^華固建設$/i,
  /^達麗建設$/i,
  /^亞昕(?:國際|建設|集團)$/i,
  /^皇普建設$/i,
  /^麗寶(?:集團|建設|機構)$/i,
  /^宏普建設$/i,
  /^新潤(?:興業|建設|機構)$/i,
  /^大陸建設$/i,
  /^忠泰(?:建設|集團)$/i,
  /^璞園(?:建築|團隊|建設)$/i,
  /^海悅(?:國際|廣告|代銷|團隊|機構)?(?:\s*[-|｜]?\s*Hiyes(?:\.tw)?)?$/i,
  /^甲山林(?:集團|廣告|機構)?$/i,
  /^新聯陽(?:實業|機構)?$/i,
  /^信義代銷$/i,
  /^上揚國際(?:建築團隊)?$/i,
  /^創意家(?:行銷)?$/i,
  /^富宇(?:建設|機構|地產)$/i,
  /^豐邑(?:機構|建設)$/i,
  /^太子建設$/i,
  /^鄉林(?:建設|集團)$/i,
  /^大華建設$/i,
  /^甲桂林(?:廣告|機構)?$/i,
  /^樂居/i,
  /^房地王(?:\s*housetube(?:\.tw)?)?$/i,
  /^591(?:新建案|房屋交易網)?$/i,
  /^住展(?:房屋網|雜誌)?$/i,
  /^1510\s*房產/i,
  /^土地婆/i,
  /^興富發\s*品味生活誌$/i,
];

/**
 * Returns true if `pageName` represents a nationwide multi-city corporate developer/agency page
 * rather than a single Taichung-specific housing project page.
 */
export function isMultiCityDeveloperPage(pageName) {
  const normalized = normalizeForMatch(pageName || '');
  if (!normalized) return false;
  // If the page name explicitly contains Taichung or a Taichung district/zone, treat as Taichung-specific
  if (/台中|臺中/.test(normalized)) return false;
  return MULTI_CITY_CORPORATE_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Unambiguous non-Taichung MRT lines / science parks / transit hubs used for early filtering
 * on nationwide `multi_city_developer` pages (zero false positives on Taichung projects).
 */
export const NON_TAICHUNG_TRANSIT_MARKERS_RE =
  /捷運板南線|捷運淡水|捷運信義線|捷運中和新蘆|新北環狀線|機場捷運A\d+|機捷A\d+|A7體育大學站|A7\s*中心商業區|A7\s*重劃|A9\s*機捷|華亞科|桃園長庚|林口長庚|萬芳醫院站|高鐵左營|高鐵台南|高鐵臺南|高鐵新竹|高鐵桃園|高雄輕軌|淡海輕軌|安坑輕軌|內湖科學園區|南港軟體園區|台南科學園區|新竹科學園區|林口三井|桃園藝文特區|台北101|高雄亞灣|亞灣特區|北高蛋黃|北高核心|南高雄|北高雄|嘉義大林|大林鎮/i;

/**
 * Resale / secondary-market brokerage chains (EXCLUDED).
 * Notice: 信義房屋 is excluded, while 信義代銷 is NOT in this list and is explicitly allowed.
 */
export const RESALE_BROKER_CHAIN_RE =
  /信義房屋|永慶房屋|永慶不動產|永義房屋|台灣房屋|住商不動產|中信房屋|21世紀不動產|東森房屋|太平洋房屋|有巢氏房屋|台慶不動產|大家房屋|全國不動產|群義房屋|中信仲介|樂屋網|好房網|591中古屋|幸福家不動產|南北房屋/i;

/**
 * Strong single-trigger resale / individual-broker ad copy indicators.
 */
export const RESALE_STRONG_SIGNALS_RE =
  /屋主急售|屋主自售|屋主割愛|屋主直售|專任委託|低於實價登錄|低於實登|比實價登錄還便宜|AI清空|AI虛擬清空|AI家具清空|中古屋|二手屋|法拍屋|急售降價|歡迎配件|同業配件|同業聯賣|仲介勿擾|免仲介費|降價求售|破盤急售|賠售/i;

/**
 * Secondary compound resale indicators (require >= 2 matches to reject so new-project copy isn't harmed).
 */
export const RESALE_COMPOUND_SIGNALS = [
  /開價\s*[\d,.]+\s*萬/i,
  /屋齡\s*(?:約\s*)?\d+\s*年/i,
  /增建滿|滿增建|頂加增建|增建到滿/i,
  /活巷|死巷|靜巷透天|臨路透天/i,
  /室內實坪|使用坪數大|前後陽台外推/i,
  /買賣找[^\s]{1,5}|不動產營業員|經紀人證號|\(\d{2,3}\)登字第\d+號/i,
  /社區稀有釋出|稀有釋出|獨家專任|屋況極佳|一卡皮箱入住/i,
];

/**
 * Overseas real-estate seminar / cross-border property investment patterns.
 * Catches seminars held even at Taichung hotels (李方艾美, 林酒店, 長榮桂冠, 裕元, 日月千禧, 金典, 萬楓, 福華).
 */
export const OVERSEAS_EXPLICIT_RE =
  /海外房產|海外置產|海外不動產|跨國置產|日本置產|東京置產|大阪置產|日本房產|東京房產|大阪房產|日本不動產|馬來西亞置產|馬來西亞房產|吉隆坡置產|泰國置產|泰國房產|曼谷置產|曼谷房產|越南置產|越南房產|柬埔寨置產|杜拜置產|杜拜房產|澳洲置產|澳洲房產|英國置產|英國房產|倫敦置產|美國置產|美國房產|菲律賓置產|第二家園|MM2H|黃金簽證投資/i;

const OVERSEAS_COUNTRIES_PATTERN =
  '(?:日本|東京|大阪|京都|福岡|沖繩|北海道|馬來西亞|吉隆坡|檳城|柔佛|新山|新加坡|泰國|曼谷|普吉島|芭達雅|清邁|越南|胡志明|河內|柬埔寨|金邊|澳洲|雪梨|墨爾本|布里斯本|英國|倫敦|曼徹斯特|杜拜|阿聯酋|美國|加州|西雅圖|德州|紐約|加拿大|溫哥華|多倫多|菲律賓|馬尼拉|希臘|葡萄牙|賽普勒斯)';

const OVERSEAS_INTENT_PATTERN =
  '(?:說明會|投資講座|置產講座|賞屋說明會|包租代管|保證回酬|租金投報|投報率|高投報|永久產權|移民置產|移居置產|買房說明|海外投資|置產首選|房市趨勢講座)';

const TAICHUNG_SEMINAR_VENUES_RE =
  /李方艾美|林酒店|長榮桂冠|裕元花園|日月千禧|台中金典|台中萬楓|台中福華|台中勤美洲際|台中老爺/i;

export const OVERSEAS_COMBO_RE = new RegExp(
  `(${OVERSEAS_COUNTRIES_PATTERN}.{0,30}${OVERSEAS_INTENT_PATTERN})|(${OVERSEAS_INTENT_PATTERN}.{0,30}${OVERSEAS_COUNTRIES_PATTERN})`,
  'i',
);

/**
 * Outer-county unmistakable location regex.
 *
 * FORBIDDEN BARE WORDS (explicitly NOT included as bare terms):
 * - 新市 (collides with 台中新市政中心 / 台中港新市鎮) -> only match 台南(市)?新市 / 臺南(市)?新市 / 新市區
 * - 新屋 (collides with 新成屋 / 買新屋) -> only match 桃園(市)?新屋(區)?
 * - 文山 (collides with 台中南屯文山里 / 文山重劃區) -> only match 台北(市)?文山(區)? / 臺北(市)?文山(區)?
 * - 副都心 (collides with 台中副都心 / 烏日副都心 / 水湳副都心) -> only match 新莊副都心 / 新北副都心
 * - 三重 (collides with 三重優惠 / 三重好禮 / 三重奏) -> only match 新北(市)?三重(區)? / 三重重劃區 / 仁義重劃區
 * - 平實 (collides with 平實價格 / 價格平實) -> only match 台南(市)?平實 / 臺南(市)?平實 / 平實重劃區 / 平實營區
 * - 大安 (collides with 台中市大安區!) -> only match 台北(市)?大安(區)? / 臺北(市)?大安(區)? / 大安森林公園
 */
export const OUTER_COUNTY_PATTERNS = [
  // Qualified versions of the 7 colliding terms
  '台南市?新市區?', '臺南市?新市區?', '新市區',
  '桃園市?新屋區?',
  '台北市?文山區?', '臺北市?文山區?', '木柵', '景美',
  '新莊副都心', '新北副都心',
  '新北市?三重區?', '三重重劃區', '仁義重劃區', '二重疏洪道',
  '台南市?平實', '臺南市?平實', '平實重劃區', '平實營區', '平實轉運站',
  '台北市?大安區?', '臺北市?大安區?', '大安森林公園',

  // Adjacent counties (Changhua / Nantou / Miaoli) — most common commute-bait offenders
  '彰化縣', '彰化市', '員林市?', '和美鎮?', '鹿港鎮?', '溪湖鎮?', '田中鎮?', '北斗鎮?',
  '花壇鄉?', '大村鄉?', '伸港鄉?', '福興鄉?', '秀水鄉?', '社頭鄉?', '二林鎮?', '埔心鄉?', '埔鹽鄉?', '永靖鄉?', '芬園鄉?',
  '南投縣', '南投市', '草屯鎮?', '埔里鎮?', '竹山鎮?', '集集鎮?', '名間鄉?', '水里鄉?', '魚池鄉?', '中興新村',
  '苗栗縣', '苗栗市', '竹南鎮?', '頭份市?', '苑裡鎮?', '通霄鎮?', '後龍鎮?', '三義鄉?', '銅鑼鄉?', '卓蘭鎮?',

  // Northern Taiwan
  '台北市', '臺北市', '新北市', '基隆市?', '桃園市', '桃園區', '中壢區?', '青埔', '八德區?', '蘆竹區?', '南崁',
  '龜山區?', 'A7重劃區', '林口區?', '板橋區?', '中和區', '永和區', '新店區', '新莊(?:副都心|區|浮世繪|重劃|頭前|塭仔圳|中原|幸福|丹鳳|迴龍)', '淡水區?', '土城區?',
  '汐止區?', '三峽區?', '鶯歌區?', '樹林區?', '五股區?', '泰山區?', '蘆洲區?', '內湖區?', '南港區?', '士林區?', '北投區?',
  '信義計畫區', '松山區?', '萬華區?', '中山區(?!路)', '大同區',
  '新竹市', '新竹縣', '竹北市?', '竹東鎮?', '湖口鄉?', '新豐鄉?', '關埔重劃區?', '高鐵新竹', '竹科(?!台中)',

  // Southern / Eastern / Offshore Taiwan
  '雲林縣', '斗六市?', '虎尾鎮?', '斗南鎮?', '麥寮',
  '嘉義市', '嘉義縣', '嘉義大林', '大林鎮', '太保市?', '朴子市?', '民雄鄉?',
  '台南市', '臺南市', '安平區?', '善化區?', '南科特區?', '歸仁區?', '仁德區?', '永康區?', '安南區', '東區虎尾寮', '虎尾寮', '九份子',
  '高雄市', '左營區?', '楠梓區?', '鼓山區?', '橋頭區?', '仁武區?', '鳳山區?', '苓雅區?', '前鎮區?', '三民區?', '小港區?', '岡山區?', '亞灣區?', '美術館特區高雄',
  '屏東縣', '屏東市', '潮州鎮?', '東港鎮?', '九如鄉',
  '宜蘭縣', '宜蘭市', '羅東鎮?', '礁溪鄉?',
  '花蓮縣', '花蓮市', '吉安鄉?',
  '台東縣', '臺東縣', '台東市', '臺東市',
  '澎湖縣', '金門縣', '連江縣', '馬祖',
];

export const OUTER_COUNTY_RE = new RegExp(`(${OUTER_COUNTY_PATTERNS.join('|')})`, 'i');

/**
 * Commute-time bait phrases where outer-county projects borrow Taichung's name.
 * e.g. "15分鐘到台中高鐵", "10分鐘進台中", "12分鐘直達台中烏日高鐵", "距台中僅8分鐘"
 */
export const TAICHUNG_COMMUTE_BAIT_RE =
  /(?:\d+\s*(?:分鐘|分|min|公里|km)[^\n。，,]{0,12}(?:到|達|直達|進|抵|接軌|銜接|前進|暢行)?\s*(?:臺中|台中)(?:高鐵|市區|烏日|七期|中科|生活圈)?)|(?:(?:近|鄰近|緊鄰|距|距離|一橋之隔|一橋直達|跨橋|銜接|接軌|直達|往返)\s*(?:臺中|台中)(?:高鐵|市區|烏日|七期|生活圈|後花園))|(?:台中後花園)/i;

/**
 * Explicit site-address indicator for an outer county, e.g. "基地位於彰化員林", "接待會館：南投草屯"
 */
const OUTER_SITE_PREFIX_RE = new RegExp(
  `(?:基地|位置|位址|地址|接待會館|接待中心|賞屋地址|座落|坐落|位於|插旗|首推|重磅進駐)[^\\n。]{0,14}(?:${OUTER_COUNTY_PATTERNS.join('|')})`,
  'i',
);

/**
 * Strong positive Taichung physical-site evidence (29 districts or exclusive Taichung zones).
 * Excludes bare "大安區" unless prefixed by 台中/臺中 so Taipei 大安區 never triggers positive Taichung evidence,
 * and prevents outer-city prefixed directional districts (e.g. 臺北西區 / 台北東區 / 台南東區) from matching.
 */
const AMBIGUOUS_DIRECTION_DISTRICTS = new Set(['中區', '東區', '南區', '西區', '北區']);
const OUTER_CITY_PREFIX_LOOKBEHIND =
  '(?<!台北市?|臺北市?|新北市?|桃園市?|新竹[市縣]?|苗栗|彰化|南投|雲林|嘉義市?|台南市?|臺南市?|高雄市?|屏東|宜蘭|花蓮|台東|臺東|台灣|臺灣)';
const TAICHUNG_EXPLICIT_DISTRICTS_PATTERN = TAICHUNG_DISTRICTS.filter((d) => d !== '大安區')
  .map((d) =>
    AMBIGUOUS_DIRECTION_DISTRICTS.has(d)
      ? `(?:臺中市?|台中市?)?${OUTER_CITY_PREFIX_LOOKBEHIND}${d}`
      : `(?:臺中市?|台中市?)?${d}`,
  )
  .join('|');

const TAICHUNG_ZONES_PATTERN = TAICHUNG_ZONES.join('|');

export const TAICHUNG_SITE_EVIDENCE_RE = new RegExp(
  `(?:(?:臺中市|台中市)(?:大安區)?|${TAICHUNG_EXPLICIT_DISTRICTS_PATTERN}|${TAICHUNG_ZONES_PATTERN})`,
  'i',
);

/**
 * Individual broker / portal page_name markers (evaluated ONLY on `page_name`, never `body`).
 */
export const PAGE_NAME_BROKER_RE = /房仲|仲介|店長|591房屋交易網|賣房|那一間房|擇居誌|永慶|住商|中信房屋|台灣房屋|信義全球資產|大台中地產網|找好房|專營[^\n]{0,8}房地產|曾小語|幸福地產安定您心|蝦爸私房室|森活廣場/i;

/**
 * Pure commercial mall / office leasing copy (zero false positives on residential/building sales).
 */
export const PURE_COMMERCIAL_LEASING_RE =
  /(?:商辦招租|火熱招商中|盛大招商|招商不限業種|複合式商場.{0,20}招商)/i;

/**
 * Individual real-estate agent registration number ((NNN)登字第XXXXXX號).
 * NOTE: Deliberately does NOT match corporate brokerage agency licenses (經紀字第) used by
 * legitimate primary sales agencies.
 */
export const PERSONAL_BROKER_LICENSE_RE = /[（(]\s*\d{2,3}\s*[）)]\s*登字第\d+號/;

/**
 * Returns true when ad copy is pure commercial mall/office leasing with no sale/presale intent.
 */
export function isPureCommercialLeasingCopy(copyText) {
  const text = String(copyText || '');
  if (!text) return false;
  return (
    PURE_COMMERCIAL_LEASING_RE.test(text) &&
    !/預售|新成屋|建案|買房|賞屋|總價|首付/i.test(text)
  );
}

/**
 * Broad zero-false-positive real-estate / housing relevance pattern (verified 0/677 false kills
 * on all real Taichung housing ads). Used ONLY on UNKNOWN discovery candidates not yet in `pages.json`
 * so unrelated e-commerce/drama/supplement/food ads never flood `pending.json` or burn Gemini quota.
 */
export const HOUSING_RELEVANCE_RE =
  /建案|新建案|預售|成屋|新成屋|接待會館|接待中心|永久會館|銷售中心|禮賓會館|賞屋|鑑賞|建商|建設|營建|代銷|置地|開發|地產|建築|重劃區|房型|[1234一二兩三四]\s*[-~～至到]?\s*[234二三四]?房|透天|別墅|電梯宅|電梯大樓|公設|坪數|\d+\s*坪|首付|自備|開案|完銷|交屋|完工|落成|基地|戶數|樓層|平車|平面車位|坡道平面|高鐵特區|捷運|公園首排|水岸|學區|雙衛|邊間|採光|格局|棟距|建坪|地坪|總價|單價|\d字頭|成家|買房|購屋|置產|入住|社區|好宅|豪宅|森宅|公園宅|捷運宅|水岸宅|景觀宅|名宅|輕豪宅|新案|定簽開|工程零付款|制震|耐震|綠建築|宜居建築|七期|八期|十一期|十二期|十三期|十四期|(?<!\d)(?:7|8|11|12|13|14)期|水湳|機捷|單元[二三四五八十二]|烏日高鐵|台中港|貴賓專線|禮賓專線|賞屋專線|鑑賞專線|預約專線|預約資訊填妥送出後/i;

/**
 * Concrete housing relevance pattern WITHOUT bare zone names (七期/水湳/機捷/14期/十四期/十三期/單元...)
 * or ambiguous bare words (捷運/水岸/學區). Required for unknown pages arriving from Track C
 * (`track_c_radar` / `track_c_geo`) so salon/clinic/restaurant ads mentioning "<zone> 預約"
 * are rejected before entering `pending.json`.
 */
export const CONCRETE_HOUSING_RE =
  /建案|新建案|預售|成屋|新成屋|接待會館|接待中心|永久會館|銷售中心|禮賓會館|賞屋|鑑賞|建商|建設|營建|營造|代銷|置地|開發|地產|建築|重劃區|房型|[1234一二兩三四]\s*[-~～至到]?\s*[234二三四]?房|透天|別墅|電梯宅|電梯大樓|公設|坪數|\d+\s*坪|首付|自備|開案|完銷|交屋|完工|落成|基地|戶數|樓層|平車|平面車位|坡道平面|高鐵特區|捷運宅|雙捷運|双捷運|水岸宅|公園首排|公園首席|公園宅|景觀宅|豪宅|森宅|名宅|輕豪宅|好宅|雙衛|邊間|採光|格局|棟距|建坪|地坪|總價|單價|\d字頭|成家|買房|購屋|置產|入住|社區|新案|定簽開|工程零付款|制震|耐震|綠建築|宜居建築|貴賓專線|禮賓專線|賞屋專線|鑑賞專線|預約專線|預約資訊填妥送出後/i;

/**
 * High-confidence housing signal used by `buildRoundRobinQueue` to prioritize real new Taichung
 * housing pages ahead of ambiguous unknown pages.
 */
export const STRONG_HOUSING_SIGNAL_RE =
  /建設|建案|新建案|預售|新成屋|接待會館|接待中心|永久會館|賞屋|預約鑑賞|貴賓專線|禮賓專線|賞屋專線|鑑賞專線|代銷|營建|重劃區|[234]\s*[-~～]\s*[34]房|首付|定簽開|工程零付款/i;

const TAICHUNG_EXPLICIT_SIGNAL_RE = new RegExp(
  `(?:${TAICHUNG_SITE_EVIDENCE_RE.source}|台中|臺中|北台中|北屯|西屯|南屯|大里|太平|豐原|沙鹿|梧棲|清水|大雅|潭子|烏日|東勢|大甲|后里|霧峰|龍井|大肚|神岡|新社|水湳|機捷|七期|八期|十一期|十二期|十三期|十四期|(?<!\\d)(?:7|8|11|12|13|14)期|單元[二三四五八十二]|中科|勤美|草悟道|逢甲|崇德|興大|高鐵特區|市醫特區|漢神洲際|豐樂公園)`,
  'i',
);

/**
 * Returns true when an ad carries explicit Taichung geographic or 04-2/04-3 landline evidence.
 * Used by `buildRoundRobinQueue` to promote Taichung ads inside `multi_city_developer` pages
 * (e.g. 樂居Daniel, 1510 房產, 遠雄房地產) to Tier 0 so they are never starved in Tier 3.
 */
export function hasExplicitTaichungSignal(ad) {
  if (!ad || typeof ad !== 'object') return false;
  const cardsText = Array.isArray(ad.cards)
    ? ad.cards
        .map((c) => [c?.title, c?.body, c?.caption, c?.link_description].filter(Boolean).join(' '))
        .join('\n')
    : '';
  const extraTexts = Array.isArray(ad.extra_texts) ? ad.extra_texts.join('\n') : '';
  const combined = normalizeForMatch(
    [
      ad.page_name,
      ad.body,
      ad.link_title,
      ad.link_caption,
      ad.link_description,
      cardsText,
      extraTexts,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  if (!combined) return false;
  if (extractTaiwanLandlines(combined).some((p) => p.isTaichung)) return true;
  return TAICHUNG_EXPLICIT_SIGNAL_RE.test(combined);
}

/**
 * Runs the zero-false-positive pre-filter on a normalized ad candidate.
 *
 * @param {object} ad - Normalized ad object ({ ad_archive_id, page_id, page_name, body, link_title, link_caption, link_description, cards, extra_texts })
 * @param {object} [options]
 * @param {string} [options.pageCategory] - Layer 1 page category ('taichung_project' | 'multi_city_developer' | 'manual_watchlist' | 'rejected')
 * @param {string} [options.discoveryTrack] - Discovery track ('track_c_radar' | 'track_c_geo' | ...)
 * @returns {{ pass: boolean, reason: string | null, details: string | null, signals: object }}
 */
export function prefilterAd(ad, { pageCategory = null, discoveryTrack = null } = {}) {
  const pageName = normalizeForMatch(ad?.page_name || '');
  const body = normalizeForMatch(ad?.body || '');
  const linkTitle = normalizeForMatch(ad?.link_title || '');
  const linkCaption = normalizeForMatch(ad?.link_caption || '');
  const linkDesc = normalizeForMatch(ad?.link_description || '');
  const cardsText = Array.isArray(ad?.cards)
    ? ad.cards
        .map((c) => [c.title, c.body, c.caption, c.link_description].filter(Boolean).join(' '))
        .join('\n')
    : '';
  const extraTexts = Array.isArray(ad?.extra_texts) ? ad.extra_texts.join('\n') : '';

  const allCopyText = normalizeForMatch(
    [body, linkTitle, linkCaption, linkDesc, cardsText, extraTexts].filter(Boolean).join('\n'),
  );
  const fullText = normalizeForMatch([pageName, allCopyText].filter(Boolean).join('\n'));

  const signals = {
    pageCategory,
    discoveryTrack,
    isAllowedAgency: ALLOWED_SALES_AGENCIES_RE.test(pageName),
    hasText: allCopyText.length > 0,
  };

  // 0. If page is already marked rejected in Layer 1, reject immediately
  if (pageCategory === 'rejected') {
    return {
      pass: false,
      reason: 'rejected_page',
      details: `Page ${ad?.page_id || ''} (${pageName}) is categorized as rejected`,
      signals,
    };
  }

  // 1. Non-real-estate industry blacklist: STRICTLY scans ONLY `page_name`!
  //    Never scans link_title / body / cards / extra_texts to protect lifestyle/amenity copy.
  if (pageCategory !== 'taichung_project' && pageName) {
    const industryMatch = pageName.match(PAGE_NAME_INDUSTRY_BLACKLIST_RE);
    if (industryMatch) {
      return {
        pass: false,
        reason: 'non_real_estate_industry',
        details: `page_name matched industry blacklist: "${industryMatch[0]}"`,
        signals,
      };
    }
  }

  // 2. Resale brokerage chains: distinguish 「信義代銷」(ALLOW) vs 「信義房屋」(EXCLUDE)
  const isSinyiAgency = /信義代銷/.test(pageName) || /信義代銷/.test(allCopyText);
  if (!isSinyiAgency) {
    const brokerMatch = fullText.match(RESALE_BROKER_CHAIN_RE);
    if (brokerMatch) {
      return {
        pass: false,
        reason: 'resale_broker_chain',
        details: `Matched resale brokerage chain: "${brokerMatch[0]}"`,
        signals,
      };
    }
    if (!signals.isAllowedAgency && pageName) {
      const pageBroker = pageName.match(PAGE_NAME_BROKER_RE);
      if (pageBroker) {
        return {
          pass: false,
          reason: 'resale_broker_chain',
          details: `page_name matched individual broker/resale portal: "${pageBroker[0]}"`,
          signals,
        };
      }
    }
  }

  // 3. Overseas real-estate seminars (even if hosted at Taichung hotels like 李方艾美 / 林酒店)
  const overseasExplicit = fullText.match(OVERSEAS_EXPLICIT_RE);
  if (overseasExplicit) {
    return {
      pass: false,
      reason: 'overseas_property',
      details: `Matched explicit overseas property term: "${overseasExplicit[0]}"`,
      signals,
    };
  }
  const overseasCombo = fullText.match(OVERSEAS_COMBO_RE);
  if (overseasCombo) {
    const hasVenue = TAICHUNG_SEMINAR_VENUES_RE.test(fullText);
    return {
      pass: false,
      reason: 'overseas_property',
      details: `Matched overseas property seminar combo: "${overseasCombo[0]}"${hasVenue ? ' (Taichung hotel venue)' : ''}`,
      signals,
    };
  }
  // Special case: Taichung hotel seminar + overseas country + property/investment wording
  if (
    TAICHUNG_SEMINAR_VENUES_RE.test(fullText) &&
    new RegExp(OVERSEAS_COUNTRIES_PATTERN, 'i').test(fullText) &&
    /說明會|講座|房產|置產|不動產|投資|收租|投報/i.test(fullText)
  ) {
    return {
      pass: false,
      reason: 'overseas_property',
      details: 'Matched overseas real-estate seminar hosted at a Taichung hotel',
      signals,
    };
  }

  // 4. Individual resale / secondary-market home signals & pure commercial leasing
  //    Personal agent registration ((NNN)登字第...) and pure commercial mall/office leasing
  //    are enforced even on previously promoted `taichung_project` pages.
  if (allCopyText && PERSONAL_BROKER_LICENSE_RE.test(allCopyText)) {
    return {
      pass: false,
      reason: 'resale_property',
      details: 'Matched individual real-estate agent registration number ((NNN)登字第...號)',
      signals,
    };
  }
  if (isPureCommercialLeasingCopy(allCopyText)) {
    return {
      pass: false,
      reason: 'non_real_estate_leasing',
      details: 'Matched pure commercial mall/office leasing copy without residential/building sale intent',
      signals,
    };
  }
  //    Skip broad resale copy checks for verified `taichung_project` pages
  const strongResale = allCopyText.match(RESALE_STRONG_SIGNALS_RE);
  if (strongResale && pageCategory !== 'taichung_project') {
    return {
      pass: false,
      reason: 'resale_property',
      details: `Matched strong resale signal: "${strongResale[0]}"`,
      signals,
    };
  }
  if (pageCategory !== 'taichung_project') {
    const compoundHits = RESALE_COMPOUND_SIGNALS.filter((re) => re.test(allCopyText));
    if (compoundHits.length >= 2) {
      return {
        pass: false,
        reason: 'resale_property',
        details: `Matched ${compoundHits.length} compound resale signals (開價/屋齡/增建滿/活巷/房仲)`,
        signals,
      };
    }
  }

  // 5. Outer-county exclusion (with forbidden colliding bare words respected!)
  //    Wait: If this is a known `taichung_project` page with 0-text creative, pass directly to Gemini!
  if (pageCategory === 'taichung_project' && !signals.hasText) {
    return {
      pass: true,
      reason: null,
      details: 'Known taichung_project zero-text creative forwarded to Gemini multimodal audit',
      signals,
    };
  }

  const landlines = extractTaiwanLandlines(fullText);
  const hasTaichungPhone = landlines.some((p) => p.isTaichung);
  const hasOutsidePhone = landlines.some((p) => p.isOutsideTaichung);
  signals.hasTaichungPhone = hasTaichungPhone;
  signals.hasOutsidePhone = hasOutsidePhone;

  const outerMatch = fullText.match(OUTER_COUNTY_RE);
  const hasCommuteBait = TAICHUNG_COMMUTE_BAIT_RE.test(allCopyText);
  const hasOuterSiteAddress = OUTER_SITE_PREFIX_RE.test(fullText);
  signals.outerMatch = outerMatch ? outerMatch[0] : null;
  signals.hasCommuteBait = hasCommuteBait;

  // 5a. Outer-county commute-bait trap: e.g. 彰化/南投/苗栗/竹北/青埔 claiming "15分鐘到台中高鐵"
  if (outerMatch && hasCommuteBait && !hasTaichungPhone) {
    return {
      pass: false,
      reason: 'outside_taichung_commute_bait',
      details: `Outer county "${outerMatch[0]}" using Taichung commute-time marketing`,
      signals,
    };
  }

  // 5b. Explicit outer-county site address or outer-county phone without Taichung phone
  if (hasOuterSiteAddress && !hasTaichungPhone) {
    return {
      pass: false,
      reason: 'outside_taichung',
      details: `Explicit outer-county site/reception location detected (${outerMatch?.[0] || 'unknown'})`,
      signals,
    };
  }

  if (hasOutsidePhone && !hasTaichungPhone) {
    return {
      pass: false,
      reason: 'outside_taichung_phone',
      details: `Non-Taichung landline detected (${landlines.find((p) => p.isOutsideTaichung)?.raw}) without Taichung 04-2/04-3 phone`,
      signals,
    };
  }

  // 5c. Outer-county location mentioned without positive Taichung physical-site evidence
  if (outerMatch) {
    // Strip commute-bait clauses before testing if genuine Taichung site evidence remains
    const textWithoutCommuteBait = allCopyText.replace(
      new RegExp(TAICHUNG_COMMUTE_BAIT_RE.source, 'gi'),
      '',
    );
    const isTainanHuweiliao =
      pageCategory !== 'taichung_project' &&
      /虎尾寮/i.test(fullText) &&
      !/台中|臺中/.test(fullText) &&
      !hasTaichungPhone;
    const hasPositiveTaichungSite =
      !isTainanHuweiliao &&
      (hasTaichungPhone ||
        TAICHUNG_SITE_EVIDENCE_RE.test(pageName) ||
        TAICHUNG_SITE_EVIDENCE_RE.test(textWithoutCommuteBait));

    if (!hasPositiveTaichungSite) {
      return {
        pass: false,
        reason: 'outside_taichung',
        details: `Matched outer-county location "${outerMatch[0]}" with no Taichung site evidence`,
        signals,
      };
    }
  }

  // 5d. Unambiguous non-Taichung transit/hub markers (e.g. 高鐵左營 / 機捷A7 / 捷運板南線) without Taichung site evidence
  //     Skipped for confirmed `taichung_project` pages so analogies like 「超越台北101」 are never falsely killed.
  if (pageCategory !== 'taichung_project') {
    const nonTcMarker = fullText.match(NON_TAICHUNG_TRANSIT_MARKERS_RE);
    if (nonTcMarker) {
      const hasPositiveTaichungSite =
        hasTaichungPhone ||
        TAICHUNG_SITE_EVIDENCE_RE.test(pageName) ||
        TAICHUNG_SITE_EVIDENCE_RE.test(allCopyText);
      if (!hasPositiveTaichungSite) {
        return {
          pass: false,
          reason: 'outside_taichung_multi_city',
          details: `Matched non-Taichung landmark/transit "${nonTcMarker[0]}" with no Taichung site evidence`,
          signals,
        };
      }
    }
  }

  // 6. Zero-false-positive real-estate relevance gate ONLY for unknown discovery pages
  //    (NEVER applied to known `taichung_project` / `manual_watchlist` pages or allowed developers/agencies!)
  //    For unknown Track C radar/geo candidates, require CONCRETE_HOUSING_RE (no bare zone names)
  //    so salon/clinic/restaurant ads mentioning "<zone> 預約" are rejected before entering pending.json.
  const isKnownTrackedPage =
    pageCategory === 'taichung_project' || pageCategory === 'manual_watchlist';
  if (!isKnownTrackedPage && !signals.isAllowedAgency) {
    const requireConcrete =
      !pageCategory &&
      (discoveryTrack === 'track_c_radar' || discoveryTrack === 'track_c_geo');
    const relevanceRe = requireConcrete ? CONCRETE_HOUSING_RE : HOUSING_RELEVANCE_RE;
    const hasHousingSignal = relevanceRe.test(fullText);
    if (!hasHousingSignal) {
      return {
        pass: false,
        reason: 'non_real_estate_irrelevant',
        details: requireConcrete
          ? 'Unknown Track C discovery candidate lacks concrete real-estate/housing signals'
          : signals.hasText
            ? 'Unknown discovery page copy has zero real-estate/housing relevance signals'
            : 'Unknown discovery 0-text page has no housing/developer signal in page_name',
        signals,
      };
    }
  }

  // Pass to Layer 3 mandatory Gemini multimodal audit
  return {
    pass: true,
    reason: null,
    details: 'Passed prefilter; queued for mandatory Gemini multimodal audit',
    signals,
  };
}
