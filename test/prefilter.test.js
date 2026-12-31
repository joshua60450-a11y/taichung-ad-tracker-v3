import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { prefilterAd } from '../src/filters/prefilter.js';

describe('Zero False-Positive Prefilter', () => {
  describe('Industry blacklist ONLY scans page_name (never link_title or body)', () => {
    const protectedHousingCopyCases = [
      {
        label: '買房送裝潢 + 大客餐廳 in body & link_title',
        ad: {
          page_name: '北屯十四期森嶼新案',
          link_title: '買房送裝潢｜大客餐廳雙面採光三房',
          body: '台中市北屯區十四期重劃區，買房送裝潢、全室木地板與大客餐廳設計！預約賞屋 04-2422-1234',
        },
      },
      {
        label: '健身房 / 瑜伽 / 身心靈 / 咖啡廳 as community amenities in body',
        ad: {
          page_name: '精銳WORLD',
          link_title: '公設涵蓋空中健身房、瑜伽教室與咖啡廳',
          body: '西屯中科特區新建案，社區公設打造飯店級健身房、靜謐瑜伽室、身心靈芳療空間與交誼咖啡廳，下樓即達診所與雙語補習班。04-2463-8888',
        },
      },
      {
        label: '精品廚具 / 家具家電 promo in body & link_title',
        ad: {
          page_name: '機捷特區星悅',
          link_title: '簽約送進口廚具與全屋家具',
          body: '台中北屯機捷特區預售屋，標配德國進口廚具、義大利精品家具折抵券！04-2233-9988',
        },
      },
    ];

    for (const tc of protectedHousingCopyCases) {
      it(`ALLOWS genuine housing ad containing: ${tc.label}`, () => {
        const res = prefilterAd(tc.ad);
        assert.equal(res.pass, true, `Unexpectedly rejected: ${res.reason} (${res.details})`);
      });
    }

    const nonRealEstatePages = [
      '台中北屯歐德廚具系統櫃',
      '西屯身心靈能量療癒室',
      '南屯極限健身房俱樂部',
      '逢甲美學牙醫診所',
      '崇德文理補習班',
      '七期精品家具沙發工廠',
      '水湳手沖咖啡廳',
      '台中名品室內設計有限公司',
    ];

    for (const pageName of nonRealEstatePages) {
      it(`EXCLUDES non-real-estate page_name: ${pageName}`, () => {
        const res = prefilterAd({
          page_name: pageName,
          body: '台中七期歡迎預約參觀 04-2255-1111',
        });
        assert.equal(res.pass, false);
        assert.equal(res.reason, 'non_real_estate_industry');
      });
    }
  });

  describe('信義代銷 (ALLOW) vs 信義房屋 (EXCLUDE)', () => {
    it('ALLOWS 信義代銷 marketing a Taichung new housing project', () => {
      const res = prefilterAd({
        page_name: '信義代銷－台中十四期新案',
        body: '台中市北屯區十四期重劃區全新預售案，信義代銷專業團隊服務 04-2244-5566',
      });
      assert.equal(res.pass, true, `Should allow 信義代銷, got ${res.reason}`);
    });

    it('EXCLUDES 信義房屋 secondary/resale brokerage', () => {
      const res = prefilterAd({
        page_name: '信義房屋 台中七期市政店',
        body: '台中市西屯區精選三房平車釋出 04-2258-1234',
      });
      assert.equal(res.pass, false);
      assert.equal(res.reason, 'resale_broker_chain');
    });

    it('EXCLUDES other resale broker chains (永慶房屋 / 台灣房屋)', () => {
      const r1 = prefilterAd({ page_name: '永慶不動產台中逢甲店', body: '西屯區美三房' });
      const r2 = prefilterAd({ page_name: '台灣房屋南屯店', body: '南屯區優質社區' });
      assert.equal(r1.pass, false);
      assert.equal(r2.pass, false);
    });
  });

  describe('Outer-county matching FORBIDS colliding bare words', () => {
    const safeTaichungCollidingCases = [
      { word: '新市', body: '台中七期新市政中心核心地段，台中港新市鎮同步綻放 04-2255-8888' },
      { word: '新屋', body: '台中北屯買新屋首選！全新預售 2-3 房 04-2422-3344' },
      { word: '文山', body: '台中市南屯區文山重劃區，文山國小旁精工三房 04-2380-5566' },
      { word: '副都心', body: '烏日副都心與水湳副都心雙軸核心 04-2338-7788' },
      { word: '三重', body: '台中太平區早鳥賞屋享三重好禮、三重優惠 04-2392-1122' },
      { word: '平實', body: '沙鹿新站價格平實，首購輕鬆入手 04-2662-3344' },
      { word: '大安', body: '台中市大安區全新電梯透天預售案 04-2671-2233' },
    ];

    for (const tc of safeTaichungCollidingCases) {
      it(`DOES NOT falsely kill Taichung ad containing bare colliding word 「${tc.word}」`, () => {
        const res = prefilterAd({
          page_name: '台中新建案官方專頁',
          body: tc.body,
        });
        assert.equal(res.pass, true, `Colliding bare word "${tc.word}" falsely triggered ${res.reason}: ${res.details}`);
      });
    }

    const trueOuterCountyCases = [
      { label: '彰化員林 + 15分鐘到台中高鐵 commute bait', body: '彰化員林新案！15分鐘到台中高鐵，輕鬆入住雙衛浴三房 04-832-1234' },
      { label: '南投草屯 + 10分鐘進台中 commute bait', body: '南投草屯景觀別墅，開車10分鐘直達台中大里霧峰！049-231-5678' },
      { label: '苗栗苑裡 commute bait', body: '苗栗苑裡全新透天，鄰近台中大甲生活圈 037-861234' },
      { label: '竹北建案', body: '新竹縣竹北市高鐵特區新推案，3-4房預約賞屋 03-550-1234' },
      { label: '青埔建案', body: '桃園中壢青埔A19首排預售屋 03-287-1234' },
      { label: '台北大安區 (qualified)', body: '台北市大安區仁愛路豪宅新案 02-2700-1234' },
      { label: '新北三重區 (qualified)', body: '新北市三重區仁義重劃區河岸宅 02-2988-1234' },
      { label: '桃園新屋區 (qualified)', body: '桃園市新屋區大地坪透天預售 03-477-1234' },
      { label: '台南新市區 (qualified)', body: '台南市新市區南科首排2-3房 06-599-1234' },
      { label: '台北文山區 (qualified)', body: '台北市文山區景美捷運宅 02-2933-1234' },
      { label: '新莊副都心 (qualified)', body: '新莊副都心旗艦商辦住宅 02-8522-1234' },
      { label: '台南平實重劃區 (qualified)', body: '台南平實重劃區指標新案 06-208-1234' },
      { label: '彰化市話 04-7xxx', body: '全新預售3房，預約賞屋請撥 04-722-8899' },
    ];

    for (const tc of trueOuterCountyCases) {
      it(`EXCLUDES outer-county ad: ${tc.label}`, () => {
        const res = prefilterAd({
          page_name: '某建案專頁',
          body: tc.body,
        });
        assert.equal(res.pass, false, `Expected outer-county rejection for ${tc.label}`);
        assert.match(res.reason, /^outside_taichung/);
      });
    }
  });

  describe('Resale / individual broker & overseas seminar exclusions', () => {
    it('EXCLUDES resale ads with 屋主急售 / 低於實價登錄 / AI清空圖', () => {
      const r1 = prefilterAd({ page_name: '台中房產小陳', body: '北屯屋主急售！低於實價登錄割愛，附AI清空圖參考' });
      assert.equal(r1.pass, false);
      assert.equal(r1.reason, 'resale_property');
    });

    it('EXCLUDES compound resale pattern: 開價 + 屋齡 + 增建滿 + 活巷', () => {
      const r = prefilterAd({
        page_name: '大里好房專賣',
        body: '台中大里正活巷透天，開價1680萬，屋齡28年，一至三樓增建滿！',
      });
      assert.equal(r.pass, false);
      assert.equal(r.reason, 'resale_property');
    });

    it('EXCLUDES overseas property seminar hosted at Taichung 李方艾美 / 林酒店', () => {
      const r1 = prefilterAd({
        page_name: '環球不動產顧問',
        body: '【台中場】本週六於台中李方艾美酒店舉辦東京、大阪置產說明會，日圓低點收租投報率6%！',
      });
      const r2 = prefilterAd({
        page_name: '東協置產家',
        body: '台中林酒店限定場｜馬來西亞吉隆坡房產投資講座，免費報名！',
      });
      assert.equal(r1.pass, false);
      assert.equal(r1.reason, 'overseas_property');
      assert.equal(r2.pass, false);
      assert.equal(r2.reason, 'overseas_property');
    });

    it('DOES NOT falsely reject Taichung project mentioning Japanese architect or TOTO fixtures', () => {
      const r = prefilterAd({
        page_name: '台中七期建築美學案',
        body: '台中市西屯區七期重劃區，禮聘日本建築大師操刀、標配日本TOTO衛浴與日本住友制震！04-2251-9999',
      });
      assert.equal(r.pass, true);
    });

    it('ALLOWS 0-text pure image/video teaser ad from known taichung_project page', () => {
      const r = prefilterAd(
        {
          page_id: '108372615294012',
          page_name: '雙橡園4117',
          body: '',
          link_title: '',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(r.pass, true);
    });

    it('ALLOWS Taichung projects using 0800 toll-free hotlines (no hyphen) & 接待中心 copy (遠雄樂元 / 遠雄敦富 / 茂居芮上)', () => {
      const leyuan = prefilterAd({
        page_name: '遠雄樂元',
        body: '是真的！花蓮有遠雄樂園，台中也有！北屯機捷特區・北屯捷運總站首排，首付55萬起，貴賓專線｜0800623888 預約鑑賞',
      });
      assert.equal(leyuan.pass, true, `遠雄樂元 falsely rejected: ${leyuan.reason} (${leyuan.details})`);

      const dunfu = prefilterAd({
        page_name: '遠雄敦富',
        body: '北屯機捷特區・好市多斜對面，明年即將交屋！接待中心｜台中市北屯區敦富路437號 貴賓專線｜04-24360816',
      });
      assert.equal(dunfu.pass, true, `遠雄敦富 falsely rejected: ${dunfu.reason} (${dunfu.details})`);

      const ruishang = prefilterAd({
        page_name: '茂居芮上',
        body: '南七期・文心森林公園 IKEA 首排 2-3房，接待中心：西屯區河南路三段109號旁 預約賞屋：04-2258-1616',
      });
      assert.equal(ruishang.pass, true, `茂居芮上 falsely rejected: ${ruishang.reason} (${ruishang.details})`);

      const wujie = prefilterAd({
        page_name: '大城吾界',
        link_title: '大城吾界',
        body: '',
      });
      assert.equal(wujie.pass, true, `大城吾界 falsely rejected: ${wujie.reason} (${wujie.details})`);

      const shenghua = prefilterAd({
        page_name: '勝華匯',
        body: '【勝華匯】成家有禮，送你遊日本！首次賞屋完成下訂簽約送星宇航空沖繩雙人來回機票！北屯機捷生活圈 貴賓專線｜04-2293-2888',
      });
      assert.equal(shenghua.pass, true, `勝華匯 falsely rejected: ${shenghua.reason} (${shenghua.details})`);

      const hengshan = prefilterAd({
        page_name: '恆山千隅｜13期公園首排2-3房',
        body: '13期｜公園‧水岸｜中山醫生活圈｜2～3房 預約鑑賞：(04)2371-0888 永久會館_恆山研究所：西區存中街32號 #恆山建設 #台中13期新案',
      });
      assert.equal(hengshan.pass, true, `恆山千隅 falsely rejected: ${hengshan.reason} (${hengshan.details})`);

      const wanmei = prefilterAd({
        page_name: '豐邑翫美',
        body: '【豐邑翫美】單元四｜大砌3~4房｜1718坪森林宅 南屯之心 貴賓專線：04-2472-5488 接待會館：向心南路×文心南九路 ＃豐邑建設 ＃元亨行銷',
      });
      assert.equal(wanmei.pass, true, `豐邑翫美 falsely rejected: ${wanmei.reason} (${wanmei.details})`);
    });

    it('DOES NOT falsely reject confirmed taichung_project ads referencing 台北101, and filters KOL/broker page names', async () => {
      const { isMultiCityDeveloperPage } = await import('../src/filters/prefilter.js');

      const taichung101 = prefilterAd(
        {
          page_id: '101682932396853',
          page_name: '浩瀚創立方4x4',
          body: '商辦地標設計靈感比肩台北101，打造旗艦企業總部',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(taichung101.pass, true, `Should allow confirmed taichung_project with 台北101 metaphor: ${taichung101.details}`);

      assert.equal(isMultiCityDeveloperPage('樂居Daniel'), true);
      assert.equal(isMultiCityDeveloperPage('1510 房產一五一十説'), true);

      for (const brokerPage of [
        '仲介帶你看',
        '藝臻店長',
        '安妮姐的那一間房',
        '一隅好宅『台中房產擇居誌』',
        '專營台中〡曾小語房地產',
        '幸福地產安定您心',
        '蝦爸私房室',
        '富旺F Plaza森活廣場 台中高鐵站前',
      ]) {
        const res = prefilterAd(
          {
            page_name: brokerPage,
            body: '北屯區精選三房熱銷中 04-2255-1234',
          },
          { pageCategory: 'taichung_project' },
        );
        assert.equal(res.pass, false, `Expected ${brokerPage} to be rejected even if taichung_project`);
        assert.equal(res.reason, 'resale_broker_chain');
      }

      // Personal agent license ((NNN)登字第XXXXXX號) rejected even on taichung_project
      const personalLicense = prefilterAd(
        {
          page_name: '某台中好宅分享',
          body: '喬立IDO一樓露臺戶1388萬 雅君 0983-631-727（111）登字第430628號',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(personalLicense.pass, false);
      assert.equal(personalLicense.reason, 'resale_property');

      // Statutory primary-sales-agency license (中市經紀字第...) MUST remain allowed
      const statutoryAgency = prefilterAd(
        {
          page_name: '麗晨語山簷',
          body: '西屯區七期新成屋 接待會館 04-2255-8888 經紀業：OO廣告 中市經紀字第00123號',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(statutoryAgency.pass, true, `Statutory agency copy falsely rejected: ${statutoryAgency.details}`);

      // Pure commercial mall/office leasing rejected even on taichung_project
      const pureOfficeLease = prefilterAd(
        {
          page_name: 'STARUP台中國際新創商辦',
          body: '#西屯商辦招租 #多元化商辦空間 歡迎進駐',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(pureOfficeLease.pass, false);
      assert.equal(pureOfficeLease.reason, 'non_real_estate_leasing');

      const pureMallLease = prefilterAd(
        {
          page_name: '台中高鐵站前廣場',
          body: '🔥火熱招商中🔥 複合式商場招商不限業種 0902-068-800',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(pureMallLease.pass, false);
      assert.equal(pureMallLease.reason, 'non_real_estate_leasing');

      // Mixed sale + lease commercial building ad MUST remain allowed
      const mixedSaleLease = prefilterAd(
        {
          page_name: '麗寶ACE 鵬程台中智匯總部',
          body: '台中東區新成屋旗艦商辦 建案租售雙贏 預約賞屋 04-2222-1234',
        },
        { pageCategory: 'taichung_project' },
      );
      assert.equal(mixedSaleLease.pass, true, `Mixed sale+lease commercial ad falsely rejected: ${mixedSaleLease.details}`);
    });

    it('rejects non-real-estate junk (even when containing developer brand substrings) and 新莊 ads while allowing genuine Taichung pages', async () => {
      const { isMultiCityDeveloperPage } = await import('../src/filters/prefilter.js');

      const junkPages = [
        { page_name: '台中太平寶佳牙醫診所', body: '植牙矯正預約專線 04-2270-1234', expected: 'non_real_estate_industry' },
        { page_name: 'iFG遠雄廣場台中店', body: '週年慶品牌聯合特賣 04-2255-0000', expected: 'non_real_estate_industry' },
        { page_name: '研光堂眼鏡', body: '配鏡買一送一 台中旗艦店', expected: 'non_real_estate_industry' },
        { page_name: '冭夯鍋物', body: '台中和牛火鍋吃到飽 04-2320-0000', expected: 'non_real_estate_industry' },
        { page_name: '明水然・樂-無菜單鐵板燒', body: '台中頂級鐵板燒饗宴', expected: 'non_real_estate_industry' },
        { page_name: '鄉林新莊浮世繪', body: '沿著臺北西區門戶軸線，新莊已站上大台北的中心！', expected: 'outside_taichung' },
      ];
      for (const item of junkPages) {
        const res = prefilterAd({ page_name: item.page_name, body: item.body });
        assert.equal(res.pass, false, `Expected ${item.page_name} to be rejected`);
        assert.equal(res.reason, item.expected, `Unexpected reason for ${item.page_name}`);
      }

      assert.equal(isMultiCityDeveloperPage('興富發 品味生活誌'), true);
      assert.equal(isMultiCityDeveloperPage('海悅廣告 Hiyes.tw'), true);
      assert.equal(isMultiCityDeveloperPage('海悅國際'), true);

      const allowedPages = [
        { page_name: '寶唐植未來', body: '台中品牌建商新案預約鑑賞 04-2310-7288' },
        { page_name: '亞昕一緻', body: '崇德商圈 2388萬起正3房' },
        { page_name: '長虹天韻 全新落成', body: '台中灣區全新成屋 04-2656-1234' },
        { page_name: '順天建設 MR.L', body: '南屯區13期重劃區 04-2380-1234' },
        { page_name: '信義代銷', body: '台中北屯區十四期預售新案 04-2241-1234' },
        { page_name: '遠雄樂元', body: '北屯機捷特區 首付55萬起 0800623888' },
      ];
      for (const item of allowedPages) {
        const res = prefilterAd({ page_name: item.page_name, body: item.body });
        assert.equal(res.pass, true, `Expected ${item.page_name} to pass, got ${res.reason}: ${res.details}`);
      }
    });
  });

  describe('Track C CONCRETE_HOUSING_RE gating', () => {
    it('exports CONCRETE_HOUSING_RE without bare zone names and rejects unknown Track C non-housing noise', async () => {
      const { CONCRETE_HOUSING_RE } = await import('../src/filters/prefilter.js');
      assert.ok(CONCRETE_HOUSING_RE instanceof RegExp);

      for (const bareZone of ['七期 預約', '水湳 預約', '機捷 預約', '14期 預約', '十四期 預約', '十三期 預約', '八期 預約', '十一期 預約', '十二期 預約', '單元二 預約']) {
        assert.equal(
          CONCRETE_HOUSING_RE.test(bareZone),
          false,
          `CONCRETE_HOUSING_RE must not match bare zone string "${bareZone}"`,
        );
      }

      const noiseAds = [
        { page_name: 'Lumi Studio', body: '七期預約享體驗價，私訊立即預約' },
        { page_name: '水湳秘境私廚', body: '水湳預約制私廚空間，歡迎線上預約' },
        { page_name: 'Aura 皮膚管理', body: '14期預約開放中，免費諮詢體驗' },
        { page_name: '北屯選物空間', body: '十四期預約來店參觀打卡送禮' },
        { page_name: '機捷時尚選貨', body: '機捷預約取貨享折扣' },
        { page_name: '十三期能量場', body: '十三期預約體驗課程' },
      ];
      for (const track of ['track_c_radar', 'track_c_geo']) {
        for (const ad of noiseAds) {
          const res = prefilterAd(ad, { pageCategory: null, discoveryTrack: track });
          assert.equal(res.pass, false, `Expected ${track} to reject "${ad.page_name}"`);
          assert.equal(res.reason, 'non_real_estate_irrelevant');
        }
      }

      // Genuine Track C housing candidates pass
      const housingAds = [
        { page_name: '七期新案', body: '七期接待會館預約賞屋 04-2255-1234' },
        { page_name: '北屯14期新作', body: '14期 2-3房 貴賓專線 04-2422-8888' },
        { page_name: '浩瀚森 PARK 千坪公園首席', body: '千坪公園首席 fb.me' },
        { page_name: '國雄無双 市府双捷運 台灣大道核心', body: '市府双捷運 fb.me' },
      ];
      for (const ad of housingAds) {
        const res = prefilterAd(ad, { pageCategory: null, discoveryTrack: 'track_c_radar' });
        assert.equal(res.pass, true, `Expected Track C housing ad "${ad.page_name}" to pass: ${res.details}`);
      }

      // Known taichung_project zero-text lead-form teaser still passes even under Track C
      const knownTeaser = prefilterAd(
        { page_id: '1072643479270116', page_name: '國泰東峰 文心崇德', body: '手機號碼 fb.me' },
        { pageCategory: 'taichung_project', discoveryTrack: 'track_c_radar' },
      );
      assert.equal(knownTeaser.pass, true);
    });
  });
});
