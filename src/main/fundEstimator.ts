/**
 * 自建基金估值引擎（fundgz 替代方案）
 *
 * 背景：2026-02 起，监管要求下架基金盘中实时估值，
 * 天天基金 fundgz.1234567.com.cn 估值接口被关闭，
 * 导致 Fishing Funds 自选基金实时估值/涨跌显示失效。
 *
 * 原理：用最新季报重仓股 + 腾讯实时行情，加权估算基金盘中涨跌幅。
 *   基金估算涨跌幅 ≈ Σ(重仓股实时涨跌幅 × 持仓权重) / Σ(有行情的持仓权重)
 *
 * 支持类型：
 *   - 普通股票/混合基金（持仓加权）
 *   - ETF 联接基金（用目标场内 ETF 实时行情，自动识别沪/深市场）
 *   - 美股 QDII（腾讯 us{code} 行情）
 *   - 黄金/商品 ETF（同上）
 *
 * 注意：仅用于个人学习研究，估算结果仅供参考，不构成投资建议。
 */

const FF_EXCH_MAP: Record<string, string> = {
  '1': 'sh', // 上交所
  '2': 'sz', // 深交所
  '3': 'bj', // 北交所
  '5': 'hk', // 港交所
  '7': 'us', // 美股
};

const FF_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function ffFetch(url: string, referer: string, fakeUA?: string): Promise<Response> {
  const resp = await fetch(url, {
    headers: {
      'User-Agent': fakeUA || FF_UA,
      Referer: referer,
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp;
}

/** 拉取基金最新季报持仓（前十大重仓股 + 权重 + 关联ETF） */
async function ffFetchHoldings(code: string, fakeUA?: string) {
  const posUrl =
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?product=EFund&FCODE=' +
    code +
    '&deviceid=1&version=6.2.8&plat=Iphone';
  const resp = await ffFetch(posUrl, 'https://fund.eastmoney.com/', fakeUA);
  const pos = await resp.json();
  return pos?.Datas || {};
}

/** 批量拉腾讯实时行情（A股/港股/美股混合，GBK 编码但数字字段不受影响） */
async function ffFetchQuotes(symbols: string[], fakeUA?: string): Promise<Record<string, { price: number; pct: number }>> {
  const quotes: Record<string, { price: number; pct: number }> = {};
  for (let i = 0; i < symbols.length; i += 40) {
    const batch = symbols.slice(i, i + 40);
    const resp = await ffFetch('https://qt.gtimg.cn/q=' + batch.join(','), 'https://gu.qq.com/', fakeUA);
    const raw = Buffer.from(await resp.arrayBuffer()).toString('latin1'); // 保持字节，只取数字字段
    const lineRe = /v_(\w+)="([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = lineRe.exec(raw)) !== null) {
      const f = m[2].split('~');
      if (f.length > 32) {
        quotes[m[1]] = { price: parseFloat(f[3]), pct: parseFloat(f[32]) };
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return quotes;
}

/** 拉取基金最近净值（作为估值基准）+ 基金名称 */
async function ffFetchNav(code: string, fakeUA?: string): Promise<{ dwjz: number; jzrq: string; name: string } | null> {
  try {
    const resp = await ffFetch('https://fund.eastmoney.com/pingzhongdata/' + code + '.js', 'https://fund.eastmoney.com/', fakeUA);
    const text = await resp.text();
    const nm = text.match(/Data_netWorthTrend\s*=\s*(\[.*?\]);/s);
    if (!nm) return null;
    const arr = JSON.parse(nm[1]);
    if (!arr.length) return null;
    const last = arr[arr.length - 1];
    const d = new Date(last.x);
    const jzrq = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let name = '';
    const nm2 = text.match(/fS_name\s*=\s*"([^"]*)"/);
    if (nm2) name = nm2[1];
    return { dwjz: last.y, jzrq, name };
  } catch {
    return null;
  }
}

/** 构造与 fundgz 原接口一致的 jsonpgz 响应 */
function ffBuildJsonpgz(code: string, name: string, jzrq: string, dwjz: number, pct: number) {
  const now = new Date();
  const gztime =
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ` +
    `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const gsz = dwjz * (1 + pct / 100);
  const fund = {
    fundcode: code,
    name,
    jzrq,
    dwjz: dwjz.toFixed(4),
    gsz: gsz.toFixed(4),
    gszzl: pct.toFixed(2),
    gztime,
  };
  return 'jsonpgz(' + JSON.stringify(fund) + ')';
}

/**
 * 估算基金盘中涨跌幅，返回 fundgz 格式的 jsonpgz 字符串。
 * 失败返回 null（调用方回退原请求）。
 */
export async function estimateFund(code: string, fakeUA?: string): Promise<string | null> {
  // 1) 拉持仓
  const datas = await ffFetchHoldings(code, fakeUA);
  const stocks = datas.fundStocks || [];
  const etfCode = datas.ETFCODE || '';

  // 2a) ETF 联接基金：无股票持仓但有关联场内 ETF，直接用 ETF 实时涨跌幅
  if (!stocks.length && etfCode) {
    const etfMarket = /^(159|16|0)/.test(etfCode) ? 'sz' : 'sh';
    const etfResp = await ffFetch('https://qt.gtimg.cn/q=' + etfMarket + etfCode, 'https://gu.qq.com/', fakeUA);
    const etfRaw = Buffer.from(await etfResp.arrayBuffer()).toString('latin1');
    const etfLine = /v_(\w+)="([^"]*)"/.exec(etfRaw);
    if (etfLine) {
      const f = etfLine[2].split('~');
      if (f.length > 32) {
        const etfPct = parseFloat(f[32]);
        if (!isNaN(etfPct)) {
          const nav = await ffFetchNav(code, fakeUA);
          if (!nav) return null;
          return ffBuildJsonpgz(code, nav.name || datas.ETFSHORTNAME || '', nav.jzrq, nav.dwjz, etfPct);
        }
      }
    }
    return null;
  }
  if (!stocks.length) return null;

  // 2) 批量拉实时行情
  const syms = stocks.map((s: any) => {
    const mkt = FF_EXCH_MAP[String(s.TEXCH)] || 'sh';
    return (mkt === 'us' ? 'us' : mkt) + s.GPDM;
  });
  const quotes = await ffFetchQuotes(syms, fakeUA);

  // 3) 加权计算
  let numer = 0;
  let denom = 0;
  for (const s of stocks) {
    const mkt = FF_EXCH_MAP[String(s.TEXCH)] || 'sh';
    const sym = (mkt === 'us' ? 'us' : mkt) + s.GPDM;
    const q = quotes[sym];
    const w = parseFloat(s.JZBL) || 0;
    if (q && !isNaN(q.pct) && w > 0) {
      numer += w * q.pct;
      denom += w;
    }
  }
  if (!denom) return null;
  const gszzl = numer / denom;

  // 4) 最近净值基准
  const nav = await ffFetchNav(code, fakeUA);
  if (!nav) return null;

  return ffBuildJsonpgz(code, nav.name || stocks[0]?.GPJC || '', nav.jzrq, nav.dwjz, gszzl);
}
