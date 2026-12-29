# 同时识别旧版独立规则集和新版合并标签。
def members:
  .rule_set | (if type == "array" then .[] else . end) | strings | split("--")[];

def sensitive_selector:
  if . == "f1tv" then "f1tv"
  elif test("^ai-(openai|claude|gemini|copilot)$") then "ai"
  else empty end;

[.outbounds[] | select(.type == "selector") | .tag] as $selectors
| [.route.rules[] | . as $rule | members | sensitive_selector |
    {expected: ., action: $rule.action, actual: $rule.outbound}] as $routes
| (["ai", "f1tv"] | all(. as $target |
    ($selectors | index($target)) != null and any($routes[]; .expected == $target)))
  and all($routes[]; .action == "route" and .actual == .expected)
