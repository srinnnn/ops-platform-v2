package main

func platformDictionaryOperation(op map[string]any, method, path string) {
	if method != "get" || path != "/api/core/v1/admin/platform-dictionary" {
		return
	}
	op["description"] = "仅有效超级管理员；平台级只读元数据，独立于品牌、店铺、P1和Functions。详见API_CONTRACT.md。"
	op["parameters"] = []any{
		map[string]any{"in": "query", "name": "platform", "required": true, "schema": map[string]any{"type": "string", "enum": []string{"tencent-youshu"}}},
		map[string]any{"in": "query", "name": "dataset", "required": false, "schema": map[string]any{"type": "string"}},
		map[string]any{"in": "query", "name": "version", "required": false, "schema": map[string]any{"type": "string"}},
	}
	result := schema(types["platformDictionaryCatalog"], 0)
	properties := result["properties"].(map[string]any)
	properties["catalog_sha256"] = map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"}
	properties["versions"] = map[string]any{"type": "array", "items": map[string]any{"type": "string"}}
	properties["platform_id"] = map[string]any{"type": "string", "const": "tencent-youshu"}
	properties["status"] = map[string]any{"type": "string", "enum": []string{"awaiting_source", "verified"}}
	result["required"] = []string{"platform_id", "platform_name", "catalog_version", "catalog_sha256", "status", "sources", "datasets", "versions"}
	op["responses"] = map[string]any{
		"200": map[string]any{"description": "平台目录；verified只表示已收录的元数据有官方依据，不表示查询接口或物理表已核实。", "content": map[string]any{"application/json": map[string]any{"schema": result}}},
		"400": map[string]any{"description": "非法、未知或重复参数"},
		"401": map[string]any{"description": "未认证"},
		"403": map[string]any{"description": "非有效超级管理员"},
		"404": map[string]any{"description": "版本或数据集不存在"},
		"503": map[string]any{"description": "身份验证或授权依赖不可用"},
	}
}
