// Official source registry for the Law Radar raw collector.
// A homepage is not a collection endpoint. Every source stays disabled until
// its exact API/feed/document endpoint, terms, and update frequency are checked.
export const SOURCES = [
  {
    id: "moj_law",
    organization: "法務部全國法規資料庫",
    catalogUrl: "https://data.gov.tw/dataset/18289",
    officialUrl: "https://law.moj.gov.tw/",
    allowedHosts: ["data.gov.tw", "law.moj.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定可排程讀取的法規資料檔端點與更新方式。",
  },
  {
    id: "executive_yuan_gazette",
    organization: "行政院公報資訊網",
    catalogUrl: "https://gazette.nat.gov.tw/egFront/index.do",
    officialUrl: "https://gazette.nat.gov.tw/egFront/index.do",
    allowedHosts: ["gazette.nat.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定公報查詢／下載端點與排程讀取方式。",
  },
  {
    id: "legislative_yuan_open_data",
    organization: "立法院開放資料平台",
    catalogUrl: "https://data.ly.gov.tw/odw/catelog.action",
    officialUrl: "https://data.ly.gov.tw/",
    allowedHosts: ["data.ly.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未選定議案資料集及其正式 API／下載端點。",
  },
  {
    id: "nlma",
    organization: "內政部國土管理署",
    catalogUrl: "https://www.nlma.gov.tw/",
    officialUrl: "https://www.nlma.gov.tw/",
    allowedHosts: ["nlma.gov.tw", "www.nlma.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定國土管理署租屋／租補資料的正式端點及更新方式。",
  },
  {
    id: "moi_pip",
    organization: "內政部不動產資訊平台",
    catalogUrl: "https://pip.moi.gov.tw/",
    officialUrl: "https://pip.moi.gov.tw/",
    allowedHosts: ["pip.moi.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定不動產資訊平台租補資料的正式端點及更新方式。",
  },
  {
    id: "mol",
    organization: "勞動部",
    catalogUrl: "https://www.mol.gov.tw/1607/28690/87756/",
    officialUrl: "https://www.mol.gov.tw/",
    allowedHosts: ["mol.gov.tw", "www.mol.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定勞動權益資料的正式 API／RSS／清單頁端點。",
  },
  {
    id: "mof",
    organization: "財政部",
    catalogUrl: "https://www.mof.gov.tw/",
    officialUrl: "https://www.mof.gov.tw/",
    allowedHosts: ["mof.gov.tw", "www.mof.gov.tw", "dot.gov.tw", "www.dot.gov.tw"],
    endpoint: null,
    enabled: false,
    disabledReason: "尚未核定租屋稅務權益資料的正式端點及更新方式。",
  },
];

export function getSource(sourceId) {
  return SOURCES.find((source) => source.id === sourceId) ?? null;
}
