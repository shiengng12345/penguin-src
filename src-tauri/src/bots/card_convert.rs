//! 卡片积木: an old card (`Message::Card`, or a raw card JSON 1.0) opened as blocks.
use serde_json::Value;

use super::blocks::{Align, Block, ButtonStyle, CardDoc, Column, Field, Header, LinkButton, Tag, HEADER_COLORS, TAG_COLORS};
use super::Message;

// --- old messages, converted -----------------------------------------------------------------------

fn new_id(n: &mut usize) -> String {
    *n += 1;
    format!("b{n}")
}

/// An old card (`Message::Card`, or a raw card JSON 1.0) as blocks; what blocks cannot hold is counted in `dropped`.
pub fn from_message(message: &Message) -> Option<(CardDoc, usize)> {
    let mut n = 0;
    match message {
        Message::Text { .. } => None,
        Message::Blocks { doc, .. } => Some((doc.clone(), 0)),
        Message::Card { title, color, body, buttons } => {
            let mut blocks = Vec::new();
            if !body.trim().is_empty() {
                blocks.push(Block::Markdown { id: new_id(&mut n), text: body.clone(), align: Align::Left });
            }
            if !buttons.is_empty() {
                let buttons = buttons.iter().enumerate().map(|(i, b)| LinkButton { text: b.text.clone(), url: b.url.clone(), style: if i == 0 { ButtonStyle::Primary } else { ButtonStyle::Default } }).collect();
                blocks.push(Block::Buttons { id: new_id(&mut n), buttons });
            }
            let color = if HEADER_COLORS.contains(&color.as_str()) { color.clone() } else { "blue".into() };
            Some((CardDoc { header: Header { title: title.clone(), subtitle: String::new(), color, tags: Vec::new() }, blocks, wide: true, at_all: false }, 0))
        }
        Message::RawCard { card } => Some(from_raw(card, &mut n)),
    }
}

fn text_of(v: &Value) -> String {
    v.get("content").and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn raw_elements(elements: &[Value], n: &mut usize, dropped: &mut usize, nested: bool, at_all: &mut bool) -> Vec<Block> {
    let mut out = Vec::new();
    for e in elements {
        let tag = e.get("tag").and_then(Value::as_str).unwrap_or_default();
        match tag {
            "markdown" if text_of(e).trim() == "<at id=all></at>" && !nested => *at_all = true,
            "markdown" => {
                let align = match e.get("text_align").and_then(Value::as_str) {
                    Some("center") => Align::Center,
                    Some("right") => Align::Right,
                    _ => Align::Left,
                };
                out.push(Block::Markdown { id: new_id(n), text: text_of(e), align });
            }
            "div" if e.get("fields").is_some() => {
                let fields: Vec<Field> = e["fields"].as_array().into_iter().flatten().map(|f| {
                    let content = f.pointer("/text/content").and_then(Value::as_str).unwrap_or_default();
                    let (key, value) = content.split_once('\n').unwrap_or((content, ""));
                    Field { key: key.trim().trim_start_matches("**").trim_end_matches("**").to_owned(), value: value.to_owned() }
                }).collect();
                let short = e["fields"].as_array().and_then(|f| f.first()).and_then(|f| f.get("is_short")).and_then(Value::as_bool).unwrap_or(true);
                out.push(Block::Fields { id: new_id(n), fields, short });
            }
            "div" => out.push(Block::Markdown { id: new_id(n), text: e.get("text").map(text_of).unwrap_or_default(), align: Align::Left }),
            "hr" => out.push(Block::Divider { id: new_id(n) }),
            "note" => {
                let text: Vec<String> = e["elements"].as_array().into_iter().flatten().filter(|x| x.get("content").is_some()).map(text_of).collect();
                if text.is_empty() {
                    *dropped += 1;
                } else {
                    out.push(Block::Note { id: new_id(n), text: text.join(" ") });
                }
            }
            "action" => {
                let mut buttons = Vec::new();
                for a in e["actions"].as_array().into_iter().flatten() {
                    // Only link buttons: a callback button needs an event subscription the owner does not have.
                    match a.get("url").and_then(Value::as_str) {
                        Some(url) if a.get("tag").and_then(Value::as_str) == Some("button") => {
                            let style = match a.get("type").and_then(Value::as_str) {
                                Some("primary") => ButtonStyle::Primary,
                                Some("danger") => ButtonStyle::Danger,
                                _ => ButtonStyle::Default,
                            };
                            buttons.push(LinkButton { text: a.pointer("/text/content").and_then(Value::as_str).unwrap_or_default().to_owned(), url: url.to_owned(), style });
                        }
                        _ => *dropped += 1,
                    }
                }
                if !buttons.is_empty() {
                    out.push(Block::Buttons { id: new_id(n), buttons });
                }
            }
            "column_set" if !nested => {
                let mut columns: Vec<Column> = e["columns"].as_array().into_iter().flatten().map(|c| Column {
                    weight: c.get("weight").and_then(Value::as_u64).map_or(1, |w| w.clamp(1, 5) as u8),
                    blocks: raw_elements(c["elements"].as_array().map(Vec::as_slice).unwrap_or_default(), n, dropped, true, at_all),
                }).collect();
                // The nearest width the builder offers.
                if columns.len() == 2 {
                    let (a, b) = (columns[0].weight, columns[1].weight);
                    let (wa, wb) = if a >= 2 * b { (2, 1) } else if b >= 2 * a { (1, 2) } else { (1, 1) };
                    (columns[0].weight, columns[1].weight) = (wa, wb);
                } else {
                    columns.iter_mut().for_each(|c| c.weight = 1);
                }
                out.push(Block::Columns { id: new_id(n), columns });
            }
            _ => *dropped += 1,
        }
    }
    out
}

fn from_raw(card: &Value, n: &mut usize) -> (CardDoc, usize) {
    let mut dropped = 0;
    let mut at_all = false;
    let blocks = raw_elements(card.get("elements").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default(), n, &mut dropped, false, &mut at_all);
    let color = card.pointer("/header/template").and_then(Value::as_str).filter(|c| HEADER_COLORS.contains(c)).unwrap_or("blue").to_owned();
    let tags = card.pointer("/header/text_tag_list").and_then(Value::as_array).into_iter().flatten().map(|t| Tag {
        text: t.pointer("/text/content").and_then(Value::as_str).unwrap_or_default().to_owned(),
        color: t.get("color").and_then(Value::as_str).filter(|c| TAG_COLORS.contains(c)).unwrap_or("neutral").to_owned(),
    }).collect();
    let header = Header {
        title: card.pointer("/header/title/content").and_then(Value::as_str).unwrap_or_default().to_owned(),
        subtitle: card.pointer("/header/subtitle/content").and_then(Value::as_str).unwrap_or_default().to_owned(),
        color,
        tags,
    };
    let wide = card.pointer("/config/wide_screen_mode").and_then(Value::as_bool).unwrap_or(true);
    (CardDoc { header, blocks, wide, at_all }, dropped)
}

