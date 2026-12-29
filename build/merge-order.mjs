export const BYPASS_MODULES = ['proxy-apps', 'lancidr'];
const SEPARATOR = '--';

export function ruleSetMembers(tag) {
  return tag.split(SEPARATOR);
}

/** 写盘和模板共用同一分段。保留来源顺序，禁止跨越特殊路由边界。 */
export function mergeOrder(order, modules) {
  const groups = [];
  for (const { module, target } of order) {
    const mod = modules[module];
    const isolated = mod.kind === 'remote' || mod.behavior === 'classical' ||
      BYPASS_MODULES.includes(module);
    const previous = groups.at(-1);
    if (!isolated && previous && !previous.isolated &&
        previous.target === target && previous.behavior === mod.behavior) {
      previous.members.push(module);
      previous.module = previous.members.join(SEPARATOR);
    } else {
      groups.push({ module, target, members: [module], behavior: mod.behavior, isolated });
    }
  }
  return groups;
}
