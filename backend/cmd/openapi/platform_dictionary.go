package main

import "sort"

func platformDictionaryOperation(op map[string]any, method, path string) {
	if method == "get" && path == "/api/core/v1/brands/{brand_id}/channel-weekly-dictionary" {
		columns := func(n int) map[string]any {
			return map[string]any{"type": "array", "items": map[string]any{"type": "string", "minLength": 1}, "minItems": n, "maxItems": n}
		}
		result := map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"version", "sha256", "fields"},
			"properties": map[string]any{
				"version": map[string]any{"const": "2026-12-11-evidence-v3"},
				"sha256":  map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"},
				"fields": map[string]any{"type": "object", "additionalProperties": false, "required": []string{"uv", "paid"},
					"properties": map[string]any{"uv": columns(24), "paid": columns(25)}},
			},
		}
		op["description"] = "仅限已登记的 ToryBurch 渠道周报工作区。员工须同时具有该应用的 view 和 dictionary.read 权限。无查询参数。"
		responses := op["responses"].(map[string]any)
		responses["200"] = map[string]any{"description": "腾讯有数报表 916 两张明细的模型字段原名及字典版本摘要。", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
		responses["404"] = map[string]any{"description": "品牌未登记、不可见或未匹配"}
		delete(responses, "409")
		return
	}
	if method != "get" || path != "/api/core/v1/admin/platform-dictionary" {
		return
	}
	op["description"] = "仅有效超级管理员；平台级只读元数据，独立于品牌、店铺、P1和Functions。详见API_CONTRACT.md。"
	op["parameters"] = []any{
		map[string]any{"in": "query", "name": "platform", "required": true, "schema": map[string]any{"type": "string", "enum": []string{"tencent-youshu"}}},
		map[string]any{"in": "query", "name": "dataset", "required": false, "description": "本目录候选入口ID；省略或空值读取全目录，不是取数接口数据集。", "schema": map[string]any{"type": "string"}},
		map[string]any{"in": "query", "name": "version", "required": false, "description": "省略或空值读取最新嵌入版本；未知版本返回404，不回退。", "schema": map[string]any{"type": "string"}},
	}
	result := schema(types["platformDictionaryCatalog"], 0)
	properties := result["properties"].(map[string]any)
	properties["catalog_sha256"] = map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"}
	properties["versions"] = map[string]any{"type": "array", "items": map[string]any{"type": "string"}}
	properties["platform_id"] = map[string]any{"type": "string", "const": "tencent-youshu"}
	properties["status"] = map[string]any{"type": "string", "enum": []string{"evidence_and_gaps_verified"}}
	required := make([]string, 0, len(properties))
	for key := range properties {
		required = append(required, key)
	}
	sort.Strings(required)
	result["required"] = required
	op["responses"] = map[string]any{
		"200": map[string]any{"description": "版本化资料目录；仅表示证据与明确缺口已核实，不表示全部字段口径或平台公共标准已确认。", "content": map[string]any{"application/json": map[string]any{"schema": result}}},
		"400": map[string]any{"description": "非法、未知或重复参数"},
		"401": map[string]any{"description": "未认证"},
		"403": map[string]any{"description": "非有效超级管理员"},
		"404": map[string]any{"description": "版本或数据集不存在"},
		"503": map[string]any{"description": "身份验证或授权依赖不可用"},
	}
}
