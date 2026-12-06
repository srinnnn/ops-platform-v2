import { useLayoutEffect, useRef } from 'react';
import template from './bape-mapping.html?raw';

export type BapeInspection = {sheets: {name: string; rows: {number: number; values: unknown[]}[]}[]};

export default function BapeMapping({inspection}: {inspection: BapeInspection}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Only the checked-in V24 template is HTML. Workbook cells are always plain text.
    const el = root.current!;
    el.innerHTML = template;
    const sheet = el.querySelector<HTMLSelectElement>('#wb-sheet')!;
    const header = el.querySelector<HTMLInputElement>('#wb-header')!;
    const grain = el.querySelector<HTMLSelectElement>('#wb-grain')!;
    const productLabel = el.querySelector<HTMLLabelElement>('#wb-product-label')!;
    const product = productLabel.querySelector('input')!;
    const table = el.querySelector<HTMLTableElement>('#wb-sample')!;
    const columns = el.querySelector<HTMLDataListElement>('#wb-columns')!;
    sheet.replaceChildren(...inspection.sheets.map(s => new Option(s.name, s.name)));
    function refresh() {
      const rows = inspection.sheets[sheet.selectedIndex]?.rows ?? [];
      const cells = rows.find(row => row.number === header.valueAsNumber)?.values ?? [];
      columns.replaceChildren(...cells.map((value, i) => new Option(String(value ?? ''), String(i + 1))));
      table.replaceChildren();
      for (const row of rows) {
        const tr = table.insertRow();
        tr.dataset.header = String(row.number === header.valueAsNumber);
        const number = document.createElement('th');
        number.scope = 'row';
        number.textContent = String(row.number);
        tr.append(number);
        for (const value of row.values) tr.insertCell().textContent = String(value ?? '');
      }
      productLabel.hidden = product.disabled = grain.value !== 'SKU';
    }
    function resetMapping() {
      for (const name of ['code','price','product']) el.querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = '';
      refresh();
    }
    sheet.addEventListener('change', resetMapping);
    header.addEventListener('input', resetMapping);
    grain.addEventListener('change', refresh);
    refresh();
    return () => {
      sheet.removeEventListener('change', resetMapping);
      header.removeEventListener('input', resetMapping);
      grain.removeEventListener('change', refresh);
    };
  }, [inspection]);
  return <div className="bape-mapping" ref={root}/>;
}
