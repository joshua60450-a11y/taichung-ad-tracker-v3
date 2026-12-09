/**
 * Core domain constants for Taichung New Housing Meta Ad Tracker v3.
 * Strict scope: physical construction site within Taichung's 29 administrative districts.
 */

export const TAIPEI_TIMEZONE = 'Asia/Taipei';

/** Exact 29 administrative districts of Taichung City (台中市 29 行政區) */
export const TAICHUNG_DISTRICTS = Object.freeze([
  '中區', '東區', '南區', '西區', '北區',
  '北屯區', '西屯區', '南屯區',
  '太平區', '大里區', '霧峰區', '烏日區',
  '豐原區', '后里區', '石岡區', '東勢區', '和平區', '新社區',
  '潭子區', '大雅區', '神岡區',
  '大肚區', '沙鹿區', '龍井區', '梧棲區', '清水區', '大甲區', '外埔區', '大安區',
]);

/** Valid district values returned by Gemini (29 districts + brand-level Taichung-wide fallback) */
export const VALID_DISTRICT_VALUES = Object.freeze([
  ...TAICHUNG_DISTRICTS,
  '全區/未指定',
]);

/** Major Taichung redevelopment zones & sub-markets (台中專屬重劃區/生活圈) */
export const TAICHUNG_ZONES = Object.freeze([
  '七期重劃區',
  '八期重劃區',
  '十一期重劃區',
  '十二期重劃區',
  '十三期重劃區',
  '十四期重劃區',
  '水湳經貿園區',
  '機捷特區',
  '單元二',
  '單元三',
  '單元四',
  '單元五',
  '單元八',
  '單元十二',
  '烏日高鐵特區',
  '台中港市鎮中心',
  '廓子重劃區',
  '太平新光重劃區',
  '嶺東建功重劃區',
  '豐原豐富專案',
  '潭子弘富重劃區',
  '沙鹿新站重劃區',
  '大里十五期',
  '草悟道勤美',
  '科博館特區',
  '美術館特區',
  '逢甲商圈',
  '中科特區',
  '崇德商圈',
  '公益路商圈',
  '文心森林公園',
  '台中火車站特區',
  '東區三井LaLaport',
]);

/** Layer 1 page categories */
export const PAGE_CATEGORIES = Object.freeze([
  'taichung_project',
  'multi_city_developer',
  'manual_watchlist',
  'rejected',
]);

/** Standardized marketing appeal taxonomy */
export const APPEAL_CATEGORIES = Object.freeze([
  '地段交通',
  '重劃區遠景',
  '低總價首購',
  '付款優惠',
  '空間格局',
  '建築美學',
  '景觀綠意',
  '學區機能',
  '品牌建商',
  '公設質感',
  '投資收租',
  '限時優惠/促銷',
  '前導預告',
]);

/** Standardized CTA types */
export const CTA_TYPES = Object.freeze([
  '預約賞屋',
  '領取資料',
  '加入LINE',
  '私訊洽詢',
  '電話洽詢',
  '活動報名',
  '品牌曝光',
  '其他',
]);

/** Standardized publisher platform labels */
export const PLATFORM_LABELS = Object.freeze({
  FACEBOOK: 'Facebook',
  INSTAGRAM: 'Instagram',
  THREADS: 'Threads',
  MESSENGER: 'Messenger',
  AUDIENCE_NETWORK: 'Audience Network',
});

/** Gemini model chain (primary + fallback) */
export const DEFAULT_GEMINI_PRIMARY_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.1-flash-lite';
