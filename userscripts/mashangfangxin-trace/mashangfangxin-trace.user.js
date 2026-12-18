// ==UserScript==
// @name         码上放心追溯码查询（MCP）
// @namespace    local.automation-script.mashangfangxin
// @version      1.1.0
// @description  在已打开的码上放心页面注册 MCP 入口：传入药品追溯码，返回药品验证与追溯信息。
// @match        https://www.mashangfangxin.com/*
// @inject-into  page
// @run-at       document-idle
// @grant        GM_mcp
// @noframes
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';

  const SAVE_DIRECTORY = 'mashangfangxin';
  // 平台追溯码：5/8 开头 20 位，或 92–99 开头 20 位（与页面校验一致）。
  const PLATFORM_CODE = /^(?:[58]\d{19}|9[2-9]\d{18})$/;
  const GS = '\x1d';
  const FIXED_AI_LENGTH = { '00': 18, '01': 14, '02': 14, '11': 6, '12': 6, '13': 6, '15': 6, '16': 6, '17': 6 };
  const KNOWN_AI = new Set(['00', '01', '02', '10', '11', '12', '13', '15', '16', '17', '20', '21', '22', '30', '37']);
  const RAW_LIMIT = 200000;
  const REQUEST_TIMEOUT = 120000;
  const SLIDER_SELECTOR = 'iframe[src*="punish"]';
  const SLIDER_MESSAGE = '码上放心页面弹出了滑块验证，请在浏览器中手动完成，查询会自动继续';

  let lastImageToken = '';

  function describeMtopError(err) {
    const ret = err?.ret?.[0];
    if (!ret) return `${err?.message || err || '请求失败'}`;
    const [type, message] = `${ret}`.split('::');
    if (type === 'FAIL_SYS_TRAFFIC_LIMIT') return '码上放心系统繁忙，请稍后重试';
    return message || type;
  }

  /**
   * 使用页面自带的 mtop 客户端，签名与防爬参数由页面处理。
   * 平台风控可能在页面弹出滑块验证，须由用户手动完成；请求在验证通过后自动继续。
   */
  /** `report` is bound to the MCP call that started this request. */
  async function mtop(api, data, report) {
    const lib = unsafeWindow.lib;
    if (!lib?.mtop?.H5Request) throw new Error('码上放心页面尚未加载完成，请刷新页面后重试');
    lib.mtop.config.prefix = 'api2';
    lib.mtop.config.mainDomain = 'mashangfangxin.com';
    lib.mtop.config.subDomain = '';
    let sliderShown = false;
    let watcher;
    let timer;
    const timeout = new Promise((resolve, reject) => {
      watcher = setInterval(() => {
        if (sliderShown || !document.querySelector(SLIDER_SELECTOR)) return;
        sliderShown = true;
        report({ status: 'slider_required', message: SLIDER_MESSAGE }).catch(console.error);
      }, 500);
      timer = setTimeout(() => reject(new Error(sliderShown
        ? '页面滑块验证未在 2 分钟内完成，请在浏览器中完成验证后重新查询'
        : '码上放心接口请求超时')), REQUEST_TIMEOUT);
    });
    try {
      return await Promise.race([
        lib.mtop.H5Request({ AntiCreep: true, api, v: '1.0', data, ecode: 1 }),
        timeout,
      ]);
    } catch (e) {
      throw new Error(describeMtopError(e));
    } finally {
      clearInterval(watcher);
      clearTimeout(timer);
    }
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function newCaptcha(saveImage, report) {
    const res = await mtop('mtop.alihealth.drug.ent.service', { serviceName: 'verificationImageService' }, report);
    const { image, token } = res?.data || {};
    if (!image || !token) throw new Error('获取验证码失败');
    lastImageToken = token;
    const captcha = { imageToken: token };
    if (saveImage) {
      try {
        const file = await GM_mcp.saveFile({
          name: `captcha-${Date.now()}.png`,
          directory: SAVE_DIRECTORY,
          data: base64ToBytes(image),
          mimeType: 'image/png',
        });
        captcha.imagePath = file.path;
        return captcha;
      } catch (e) {
        captcha.saveError = `${e?.message || e}`;
      }
    }
    captcha.image = `data:image/png;base64,${image}`;
    return captcha;
  }

  // ---- 追溯码格式（移植自页面 gs1Util） ----

  const isKnownAi = ai => KNOWN_AI.has(ai) || ai.length >= 3 && /^2[45]/.test(ai);
  const isGS1Code = code => (code.startsWith('(01)') ? /^\(01\)\d{14}/ : /^01\d{14}/).test(code);
  const isSSCCCode = code => (code.startsWith('(00)') ? /^\(00\)\d{18}/ : /^00\d{18}/).test(code);

  function parseAiPairs(code) {
    const pairs = [];
    let pos = 0;
    while (pos < code.length) {
      if (code[pos] === GS) {
        pos += 1;
        continue;
      }
      const ai = [2, 3, 4].map(n => code.slice(pos, pos + n)).find((s, i) => s.length === i + 2 && isKnownAi(s));
      if (!ai) break;
      pos += ai.length;
      const fixed = FIXED_AI_LENGTH[ai];
      const gsPos = fixed ? -1 : code.indexOf(GS, pos);
      const end = fixed ? Math.min(pos + fixed, code.length) : gsPos >= 0 ? gsPos : code.length;
      pairs.push([ai, code.slice(pos, end)]);
      pos = gsPos >= 0 ? gsPos + 1 : end;
    }
    return pairs;
  }

  /** GS1 / SSCC 码转为页面使用的带括号格式。 */
  function formatGs1(code) {
    if (/\(\d{2,4}\)/.test(code)) return code;
    if (isSSCCCode(code)) return `(00)${code.slice(2, 20)}`;
    const pairs = parseAiPairs(code);
    return pairs.length ? pairs.map(([ai, data]) => `(${ai})${data}`).join('') : code;
  }

  function normalizeCode(raw) {
    // 与页面输入框相同的字符过滤，额外去掉空格。
    const code = `${raw ?? ''}`.replace(/[^\d\w()\x1d]/g, '');
    if (!code) throw new Error('请传入追溯码 code');
    if (PLATFORM_CODE.test(code)) return code;
    if (isGS1Code(code) || isSSCCCode(code)) return formatGs1(code);
    throw new Error('追溯码格式不支持：应为 20 位药品追溯码（5/8/92–99 开头）或 GS1 码');
  }

  /** 页面把参数拼入结果页地址后再解析；按相同规则解析，保证与网页查询参数一致。 */
  function parseQuery(search) {
    const out = {};
    search.replace(/([^?&=]+)=([^?&=]*)/g, (m, k, v) => {
      out[decodeURIComponent(k)] = decodeURIComponent(v);
      return m;
    });
    return out;
  }

  // ---- 查询 ----

  const EXCEPTION_MESSAGES = [
    [info => +info.retCode === 1 && [11, 12].includes(+info.subRetCode), '该药品未入驻“码上放心”，系统查无此码'],
    [info => +info.retCode === 1 && +info.subRetCode === 13,
      '生产企业未将生产批号、生产日期及有效期至等信息上传到“码上放心”，因此无法正常显示药品追溯信息'],
    [info => +info.retCode === 2, '该码已被注销'],
  ];

  function compact(obj) {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null && v !== ''));
  }

  function summarize(code, info, spec) {
    const scanCount = ['queryEquipmenCount', 'queryTbUserCount', 'queryDefatulCount']
      .reduce((sum, key) => sum + (+info[key] || 0), 0);
    const longTerm = info.expiryDateFormat === '长期';
    const expired = +new Date(info.expiryDate) < +new Date(info.sysCurrTime);
    const isVaccine = `${info.physicDetailType}` === '8';
    const recalled = isVaccine && `${info.isRecall}` === 'true';
    const normal = scanCount < 2 && !expired && !recalled;
    return compact({
      追溯码: code,
      药品名称: info.drugName || info.prodName || spec.physicName,
      药品通用名称: spec.physicName,
      药品商品名称: spec.prodName,
      药品验证: normal ? '正常' : '异常',
      有效期状态: longTerm ? '长期有效' : expired ? '药品已过期' : info.expiryDate ? '在保质期内' : '',
      有效期至: longTerm ? '' : info.expiryDate,
      扫码人数: scanCount,
      扫码提示: scanCount < 2 ? '扫码人数在正常范围内' : `此码已被${scanCount}人验证过，谨防假冒`,
      召回: recalled ? '该药品目前属于召回范围内' : '',
      生产企业: info.entName || spec.produceEntName,
      上市许可持有人: spec.authorizerEntInfo?.entName || spec.authorizerEntName,
      药品批准文号: spec.approvalLicenceNo || info.approvalNo,
      剂型: spec.prepnTypeDesc || info.prepnType,
      制剂规格: spec.prepnSpec || info.specifications,
      包装规格: spec.pkgSpec || info.pkgSpec,
      生产批号: info.productionBatch || info.batchNo,
      生产日期: info.originalProduceDate || info.productionDate,
      药品有效期: spec.expiryTerm,
    });
  }

  async function query(params, report) {
    const code = normalizeCode(params.code);
    const saveImage = params.saveImage !== false;
    const captcha = `${params.captcha ?? ''}`.trim();
    if (!captcha) {
      return {
        ok: false,
        status: 'captcha_required',
        message: '请识别验证码图片，再携带 captcha 和 imageToken 重新调用',
        code,
        ...await newCaptcha(saveImage, report),
      };
    }
    const imageToken = `${params.imageToken || lastImageToken}`;
    if (!imageToken) throw new Error('缺少 imageToken，请先获取验证码');

    const check = await mtop('mtop.alijk.code.search.checkCode', { code: captcha, token: imageToken }, report);
    if (`${check?.data?.result}` !== 'true') {
      // 页面在验证码错误后会刷新验证码，旧 imageToken 不再可用。
      return {
        ok: false,
        status: 'captcha_wrong',
        message: '验证码错误，请识别新的验证码后重试',
        code,
        ...await newCaptcha(saveImage, report),
      };
    }

    const show = await mtop('mtop.alijk.code.search.getshowurl', { code }, report);
    const showUrl = `${show?.data?.result || ''}`;
    if (!`${show?.ret?.[0] || ''}`.startsWith('SUCCESS') || !showUrl.includes('token=')) {
      throw new Error('获取查询凭证失败');
    }
    const q = parseQuery(`?code=${encodeURIComponent(code)}&token=${showUrl.split('token=')[1]}`
      + `&imageToken=${imageToken}&imageCode=${captcha}`);

    const resource = await mtop('mtop.alijk.code.search.getdrugresource.forweb', {
      code: q.code,
      token: q.token,
      queryAppName: 'web',
      imageCode: q.imageCode,
      imageToken: q.imageToken,
      firstQuery: 1,
    }, report);
    const info = resource?.data || {};
    const exception = EXCEPTION_MESSAGES.find(([test]) => test(info));
    if (exception) return { ok: false, status: 'no_trace_info', message: exception[1], code };
    delete info.productInfoDTO;

    const isVaccine = `${info.physicDetailType}` === '8';
    let spec = {};
    let detailError;
    try {
      const detail = await mtop('mtop.alijk.code.search.querydrugentbase', {
        retailRefEntId: info.retailRefEntId || '',
        drugEntBaseInfoId: info.drugEntBaseInfoId || '',
        physicDetailType: info.physicDetailType || '',
        batchNo: (isVaccine ? info.productionBatch || info.batchNo : info.batchNo) || '',
        code,
        produceInfoId: info.produceInfoId || '',
      }, report);
      spec = detail?.data || {};
    } catch (e) {
      detailError = `${e?.message || e}`;
    }

    const result = {
      ok: true,
      status: 'completed',
      code,
      summary: summarize(code, info, spec),
      drugInfo: info,
      drugDetail: spec,
      detailError,
    };
    if (JSON.stringify(result).length > RAW_LIMIT) {
      delete result.drugDetail;
      result.note = '药品详情过大，已省略 drugDetail';
    }
    return result;
  }

  const saveImageSchema = {
    type: 'boolean',
    description: '默认 true：验证码保存为 PNG 并返回 imagePath；false 时只返回 data URL',
  };

  GM_mcp.register({
    query: {
      description: '查询药品追溯码。首次调用只传 code，返回验证码；识别后携带 captcha 和 imageToken 再次调用得到追溯信息。也可直接传追溯码字符串。',
      inputSchema: {
        type: ['object', 'string'],
        properties: {
          code: { type: 'string', description: '20 位药品追溯码（可含空格），或 GS1、SSCC 码' },
          captcha: { type: 'string', description: '识别出的验证码' },
          imageToken: { type: 'string', description: '与验证码一起返回的 imageToken' },
          saveImage: saveImageSchema,
        },
        required: ['code'],
      },
      handle: ({ params, report }) => query(params && typeof params === 'object' ? params : { code: params }, report),
    },
    captcha: {
      description: '只获取新的验证码',
      inputSchema: { type: 'object', properties: { saveImage: saveImageSchema } },
      handle: async ({ params, report }) => ({
        ok: true,
        status: 'captcha',
        ...await newCaptcha(params?.saveImage !== false, report),
      }),
    },
  }).catch(console.error);
})();
