{
  "log": { "level": "info", "timestamp": true },
  "http_clients": [{ "tag": "direct-download" }],
  "dns": {
    "servers": [
      { "type": "https", "tag": "local-dns", "server": "223.5.5.5", "path": "/dns-query" },
      { "type": "https", "tag": "local-dns-2", "server": "doh.pub", "path": "/dns-query", "domain_resolver": "local-dns-udp" },
      { "type": "udp", "tag": "local-dns-udp", "server": "223.6.6.6" },
      {
        "type": "https",
        "tag": "v6-probe",
        "server": "dns.alidns.com",
        "path": "/dns-query",
        "tls": { "enabled": true, "server_name": "dns.alidns.com" },
        "domain_resolver": { "server": "local-dns", "strategy": "ipv6_only" }
      },
      { "type": "https", "tag": "remote-dns", "server": "1.1.1.1", "path": "/dns-query", "detour": "proxies" },
      { "type": "tls", "tag": "remote-dns-2", "server": "8.8.8.8", "detour": "proxies" },
      { "type": "fakeip", "tag": "fakeip", "inet4_range": "198.18.0.0/15", "inet6_range": "fc00::/18" }
    ],
    "rules": {{DNS_RULES}},
    "final": "local-dns",
    "strategy": "prefer_ipv4",
    "timeout": "5s",
    "optimistic": true,
    "cache_capacity": 8192
  },
  "inbounds": [
    {
      "type": "tun",
      "tag": "tun-in",
      "address": ["10.66.0.1/30", "fdfe:dcba:9876::1/126"],
      "auto_route": true,
      "strict_route": true,
      "mtu": 1400
    },
    { "type": "mixed", "tag": "mixed-in", "listen": "127.0.0.1", "listen_port": 7890 }
  ],
  "outbounds": [
    { "type": "selector", "tag": "proxies", "outbounds": ["DIRECT"], "default": "DIRECT", "interrupt_exist_connections": true },
    { "type": "selector", "tag": "f1tv", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "ai-openai", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "ai-claude", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "ai-gemini", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "ai-copilot", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "direct", "outbounds": ["DIRECT"], "interrupt_exist_connections": true },
    { "type": "selector", "tag": "final", "outbounds": ["DIRECT", "proxies"], "default": "DIRECT", "interrupt_exist_connections": true },
    { "type": "direct", "tag": "DIRECT" }
  ],
  "route": {
    "auto_detect_interface": true,
    "default_http_client": "direct-download",
    "default_domain_resolver": "local-dns",
    "final": "final",
    "rule_set": {{RULE_SET}},
    "rules": {{RULES}}
  },
  "experimental": {
    "cache_file": { "enabled": true, "store_fakeip": true, "store_dns": true },
    "clash_api": { "external_controller": "127.0.0.1:9090" }
  }
}
