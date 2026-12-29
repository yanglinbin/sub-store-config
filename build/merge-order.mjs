/** 写盘和模板共用同一分段。保留来源顺序，禁止跨越特殊路由边界。 */
export function mergeOrder(order, modules) {
  const groups = [];
  for (const { module, target } of order) {
    const mod = modules[module];
    const isolated = mod.kind === 'remote' || mod.behavior === 'classical' ||
      module === 'proxy-apps' || module === 'lancidr';
    const previous = groups.at(-1);
    if (!isolated && previous && !previous.isolated &&
        previous.target === target && previous.behavior === mod.behavior) {
      previous.members.push(module);
      previous.module = previous.members.join('--');
    } else {
      groups.push({ module, target, members: [module], behavior: mod.behavior, isolated });
    }
  }
  return groups;
}
