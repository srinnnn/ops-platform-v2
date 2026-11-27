// Squarified treemap: each rectangle keeps exactly the same share of the canvas
// as its hours. Visual gutters are drawn inside that allocated rectangle.
export function treemapLayout(rows, width, height) {
  const positive = rows.filter(row => Number.isFinite(row.hours) && row.hours > 0)
    .sort((a, b) => Number(!!a.isOther) - Number(!!b.isOther) || b.hours - a.hours || a.id.localeCompare(b.id));
  const total = positive.reduce((sum, row) => sum + row.hours, 0);
  if (!total || width <= 0 || height <= 0) return [];
  const nodes = positive.map(row => ({ ...row, area: row.hours / total * width * height }));
  const result = [];
  let x = 0, y = 0, remainingWidth = width, remainingHeight = height, index = 0;
  const worstRatio = (group, side) => {
    const sum = group.reduce((value, node) => value + node.area, 0);
    const max = Math.max(...group.map(node => node.area)), min = Math.min(...group.map(node => node.area));
    return Math.max(side * side * max / (sum * sum), sum * sum / (side * side * min));
  };
  while (index < nodes.length) {
    const side = Math.min(remainingWidth, remainingHeight);
    const group = [nodes[index++]];
    while (index < nodes.length && worstRatio([...group, nodes[index]], side) <= worstRatio(group, side)) {
      group.push(nodes[index++]);
    }
    const area = group.reduce((sum, node) => sum + node.area, 0);
    if (remainingWidth >= remainingHeight) {
      const columnWidth = index === nodes.length ? remainingWidth : area / remainingHeight;
      let offset = y;
      group.forEach((node, i) => {
        const nodeHeight = i === group.length - 1 ? y + remainingHeight - offset : node.area / columnWidth;
        result.push({ ...node, x, y: offset, width: columnWidth, height: nodeHeight });
        offset += nodeHeight;
      });
      x += columnWidth; remainingWidth -= columnWidth;
    } else {
      const rowHeight = index === nodes.length ? remainingHeight : area / remainingWidth;
      let offset = x;
      group.forEach((node, i) => {
        const nodeWidth = i === group.length - 1 ? x + remainingWidth - offset : node.area / rowHeight;
        result.push({ ...node, x: offset, y, width: nodeWidth, height: rowHeight });
        offset += nodeWidth;
      });
      y += rowHeight; remainingHeight -= rowHeight;
    }
  }
  return result;
}

// Collapse the low-value tail until every primary tile can carry a label.
// Other uses its real combined hours and participates in the same layout.
export function compactTreemap(rows, width, height) {
  const positive = rows.filter(row => Number.isFinite(row.hours) && row.hours > 0)
    .sort((a, b) => b.hours - a.hours || a.id.localeCompare(b.id));
  const limit = width < 500 ? 20 : width < 850 ? 26 : 32;
  let keep = Math.min(limit, positive.length);
  let nodes = [];
  while (keep > 0) {
    const tail = positive.slice(keep);
    const other = tail.length ? [{ id: '__treemap_other__', name: '其他', category: '其他', hours: tail.reduce((sum, row) => sum + row.hours, 0), isOther: true, items: tail }] : [];
    nodes = treemapLayout([...positive.slice(0, keep), ...other], width, height);
    const small = nodes.some(node => !node.isOther && (node.width < 58 || node.height < 48));
    const tinyOther = nodes.some(node => node.isOther && Math.min(node.width, node.height) < 64);
    if (keep === 1 || !small && !tinyOther) break;
    keep -= 1;
  }
  return nodes;
}

export function categoryGradient(segments, width) {
  const total = segments.reduce((sum, segment) => sum + segment.hours, 0);
  if (!total) return 'none';
  const stops = [`${segments[0].color} 0%`];
  let consumed = 0;
  segments.slice(0, -1).forEach((segment, index) => {
    consumed += segment.hours;
    const next = segments[index + 1];
    // At most a 3 px transition; short segments retain their own color center.
    const half = Math.min(1.5 / Math.max(width, 1), segment.hours / total / 4, next.hours / total / 4);
    const boundary = consumed / total;
    stops.push(`${segment.color} ${(boundary - half) * 100}%`, `${next.color} ${(boundary + half) * 100}%`);
  });
  stops.push(`${segments.at(-1).color} 100%`);
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}
