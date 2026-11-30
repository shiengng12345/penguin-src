//! Argument check at the trust boundary: the subset of JSON Schema the tool
//! schemas use (type, required, properties, additionalProperties: false,
//! enum, min/maxLength, minimum/maximum, items, maxItems, maxProperties). A schema keyword
//! outside the subset is a programming error and refuses the call.
use serde_json::Value;

const KNOWN: &[&str] = &[
    "type", "required", "properties", "additionalProperties", "enum", "minLength", "maxLength",
    "minimum", "maximum", "items", "maxItems", "description", "pattern", "maxProperties",
];

pub(crate) fn validate(schema: &Value, value: &Value) -> Result<(), String> {
    check(schema, value, "args")
}

fn type_ok(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "number" => value.is_number(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "null" => value.is_null(),
        _ => false,
    }
}

fn check(schema: &Value, value: &Value, at: &str) -> Result<(), String> {
    let Some(schema) = schema.as_object() else {
        return Err(format!("{at}: tool schema is not an object"));
    };
    if let Some(unknown) = schema.keys().find(|k| !KNOWN.contains(&k.as_str())) {
        return Err(format!("{at}: tool schema uses unsupported keyword {unknown}"));
    }
    if let Some(kind) = schema.get("type") {
        let ok = match kind {
            Value::String(k) => type_ok(k, value),
            Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).any(|k| type_ok(k, value)),
            _ => false,
        };
        if !ok {
            return Err(format!("{at} must be {kind}"));
        }
    }
    if let Some(options) = schema.get("enum").and_then(Value::as_array) {
        if !options.contains(value) {
            return Err(format!("{at} must be one of {}", Value::Array(options.clone())));
        }
    }
    if let Some(text) = value.as_str() {
        let n = text.chars().count() as u64;
        if let Some(min) = schema.get("minLength").and_then(Value::as_u64) {
            if n < min {
                return Err(format!("{at} is shorter than {min} characters"));
            }
        }
        if let Some(max) = schema.get("maxLength").and_then(Value::as_u64) {
            if n > max {
                return Err(format!("{at} is longer than {max} characters"));
            }
        }
        if let Some(pattern) = schema.get("pattern").and_then(Value::as_str) {
            let re = regex::Regex::new(pattern).map_err(|_| format!("{at}: tool schema pattern is invalid"))?;
            if !re.is_match(text) {
                return Err(format!("{at} does not match {pattern}"));
            }
        }
    }
    if let Some(number) = value.as_f64() {
        if let Some(min) = schema.get("minimum").and_then(Value::as_f64) {
            if number < min {
                return Err(format!("{at} must be at least {min}"));
            }
        }
        if let Some(max) = schema.get("maximum").and_then(Value::as_f64) {
            if number > max {
                return Err(format!("{at} must be at most {max}"));
            }
        }
    }
    if let Some(items) = value.as_array() {
        if let Some(max) = schema.get("maxItems").and_then(Value::as_u64) {
            if items.len() as u64 > max {
                return Err(format!("{at} has more than {max} items"));
            }
        }
        if let Some(item_schema) = schema.get("items") {
            for (i, item) in items.iter().enumerate() {
                check(item_schema, item, &format!("{at}[{i}]"))?;
            }
        }
    }
    if let Some(map) = value.as_object() {
        if let Some(max) = schema.get("maxProperties").and_then(Value::as_u64) {
            if map.len() as u64 > max {
                return Err(format!("{at} has more than {max} entries"));
            }
        }
        let props = schema.get("properties").and_then(Value::as_object);
        for name in schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if !map.contains_key(name) {
                return Err(format!("{at}.{name} is required"));
            }
        }
        for (key, item) in map {
            match props.and_then(|p| p.get(key)) {
                Some(sub) => check(sub, item, &format!("{at}.{key}"))?,
                None => match schema.get("additionalProperties") {
                    Some(Value::Bool(false)) => return Err(format!("{at}.{key} is not a known argument")),
                    Some(sub @ Value::Object(_)) => check(sub, item, &format!("{at}.{key}"))?,
                    _ => {}
                },
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Every keyword in a schema, nested ones too (the check only meets a keyword when an argument reaches it).
    fn unknown(schema: &Value, at: &str, out: &mut Vec<String>) {
        let Some(map) = schema.as_object() else { return };
        for (k, v) in map {
            match k.as_str() {
                "properties" => v.as_object().into_iter().flatten().for_each(|(name, sub)| unknown(sub, &format!("{at}.{name}"), out)),
                "items" | "additionalProperties" => unknown(v, &format!("{at}.{k}"), out),
                other if !KNOWN.contains(&other) => out.push(format!("{at}: {other}")),
                _ => {}
            }
        }
    }

    /// UAT 1.16.0: ops_investigate's grafana_vars carried maxProperties, so every call naming it failed.
    #[test]
    fn every_tool_schema_uses_only_keywords_the_check_knows() {
        crate::ai_bridge::registry::ensure_registered();
        let mut out = Vec::new();
        for tool in crate::ai_bridge::registry::tools() {
            unknown(&tool.handler.input_schema(), tool.name, &mut out);
        }
        assert!(out.is_empty(), "{out:?}");
    }

    #[test]
    fn max_properties_limits_an_object() {
        let schema = json!({ "type": "object", "maxProperties": 2 });
        assert!(validate(&schema, &json!({ "a": 1, "b": 2 })).is_ok());
        assert!(validate(&schema, &json!({ "a": 1, "b": 2, "c": 3 })).unwrap_err().contains("more than 2 entries"));
    }
}
