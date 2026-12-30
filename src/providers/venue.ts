// Match venue aliases explicitly. Never collapse distinct NYSE and Arca listings.
export function venue(exchange: string) {
  const name = exchange.toUpperCase().replace(/[ ._-]/g, "");
  if (/^(NASDAQ(GS|GM|CM|GLOBALSELECTMARKET|GLOBALMARKET|CAPITALMARKET)?|NMS|NGM|NCM|XNAS)$/.test(name)) return "NASDAQ";
  if (/^(NYSE|NYQ|XNYS|NEWYORKSTOCKEXCHANGE)$/.test(name)) return "NYSE";
  if (/^(NYSEARCA|PCX|ARCX|ARCA)$/.test(name)) return "NYSEARCA";
  if (/^(NYSEAMERICAN|AMEX|ASE|XASE)$/.test(name)) return "AMEX";
  return name;
}
