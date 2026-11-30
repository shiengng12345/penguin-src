//! 卡片积木: compile snapshots, checks, variables, old-card conversion, warnings, and the send path's refusals.
use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::blocks::*;
use super::card_preview::secret_like;
use super::starters::starters;
use super::{body_of, template_message, BotDetail, Button, Config, Message};

fn doc() -> CardDoc {
    serde_json::from_value(json!({
        "header": { "title": "发布 · {{service}}", "subtitle": "每周", "color": "green", "tags": [{ "text": "{{env}}", "color": "green" }] },
        "blocks": [
            { "type": "markdown", "id": "m1", "text": "**{{service}}** 发布了", "align": "center" },
            { "type": "columns", "id": "c1", "columns": [
                { "weight": 2, "blocks": [{ "type": "markdown", "id": "m2", "text": "左" }] },
                { "weight": 1, "blocks": [{ "type": "note", "id": "n2", "text": "右" }] }
            ] },
            { "type": "fields", "id": "f1", "fields": [{ "key": "发布人", "value": "{{owner}}" }] },
            { "type": "buttons", "id": "b1", "buttons": [{ "text": "打开", "url": "{{link}}", "style": "primary" }, { "text": "回滚", "url": "https://example.com/r", "style": "danger" }] },
            { "type": "divider", "id": "d1" },
            { "type": "note", "id": "n1", "text": "Penguin" }
        ]
    }))
    .unwrap()
}

fn vals(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect()
}

fn full() -> BTreeMap<String, String> {
    vals(&[("service", "order"), ("env", "测试"), ("owner", "值班"), ("link", "https://example.com/x")])
}

fn bot(config: Config) -> BotDetail {
    BotDetail { id: "b".into(), name: "b".into(), config, revision: 1, created_at: 0, updated_at: 0, last_test: None }
}

fn webhook(keyword: Option<&str>, secret: bool) -> BotDetail {
    bot(Config::Webhook { url: "https://open.larksuite.com/open-apis/bot/v2/hook/abcdefgh12".into(), secret: secret.then(|| "s".into()), keyword: keyword.map(Into::into) })
}

fn app() -> BotDetail {
    bot(Config::App { platform: super::Platform::Lark, app_id: "a".into(), app_secret: "s".into(), listen: false })
}

#[test]
fn compiles_to_lark_card_json_1_0() {
    let card = doc().fill(&full()).compile();
    assert_eq!(
        card,
        json!({
            "config": { "wide_screen_mode": true, "enable_forward": true },
            "header": {
                "template": "green",
                "title": { "tag": "plain_text", "content": "发布 · order" },
                "subtitle": { "tag": "plain_text", "content": "每周" },
                "text_tag_list": [{ "tag": "text_tag", "text": { "tag": "plain_text", "content": "测试" }, "color": "green" }]
            },
            "elements": [
                { "tag": "markdown", "content": "**order** 发布了", "text_align": "center" },
                { "tag": "column_set", "flex_mode": "none", "background_style": "default", "columns": [
                    { "tag": "column", "width": "weighted", "weight": 2, "vertical_align": "top", "elements": [{ "tag": "markdown", "content": "左" }] },
                    { "tag": "column", "width": "weighted", "weight": 1, "vertical_align": "top", "elements": [{ "tag": "note", "elements": [{ "tag": "lark_md", "content": "右" }] }] }
                ] },
                { "tag": "div", "fields": [{ "is_short": true, "text": { "tag": "lark_md", "content": "**发布人**\n值班" } }] },
                { "tag": "action", "actions": [
                    { "tag": "button", "text": { "tag": "plain_text", "content": "打开" }, "type": "primary", "url": "https://example.com/x" },
                    { "tag": "button", "text": { "tag": "plain_text", "content": "回滚" }, "type": "danger", "url": "https://example.com/r" }
                ] },
                { "tag": "hr" },
                { "tag": "note", "elements": [{ "tag": "lark_md", "content": "Penguin" }] }
            ]
        })
    );
}

#[test]
fn at_all_and_narrow() {
    let mut d = doc();
    d.at_all = true;
    d.wide = false;
    let card = d.compile();
    assert_eq!(card["elements"][0], json!({ "tag": "markdown", "content": "<at id=all></at>" }));
    assert_eq!(card["config"]["wide_screen_mode"], json!(false));
}

#[test]
fn variables_in_order_and_fill_keeps_unknown() {
    assert_eq!(doc().variables(), ["service", "env", "owner", "link"]);
    let half = doc().fill(&vals(&[("service", "order")]));
    assert_eq!(half.variables(), ["env", "owner", "link"]);
    assert_eq!(half.header.title, "发布 · order");
}

#[test]
fn checks_refuse_what_lark_cannot_draw() {
    assert!(doc().check().is_ok());
    let bad = |f: &dyn Fn(&mut CardDoc)| {
        let mut d = doc();
        f(&mut d);
        d.check().is_err()
    };
    assert!(bad(&|d| d.header.title = " ".into()));
    assert!(bad(&|d| d.header.color = "pink".into()));
    assert!(bad(&|d| d.header.tags = (0..4).map(|i| Tag { text: format!("t{i}"), color: "blue".into() }).collect()));
    assert!(bad(&|d| d.blocks.push(Block::Markdown { id: "m1".into(), text: "x".into(), align: Align::Left })), "duplicate id");
    assert!(bad(&|d| d.blocks.push(Block::Buttons { id: "x".into(), buttons: vec![] })));
    assert!(bad(&|d| d.blocks.push(Block::Buttons { id: "x".into(), buttons: vec![LinkButton { text: "a".into(), url: "javascript:alert(1)".into(), style: ButtonStyle::Default }] })));
    assert!(bad(&|d| d.blocks.push(Block::Columns { id: "x".into(), columns: vec![Column { weight: 1, blocks: vec![] }] })), "one column");
    assert!(bad(&|d| d.blocks.push(Block::Columns { id: "x".into(), columns: vec![Column { weight: 6, blocks: vec![] }, Column { weight: 1, blocks: vec![] }] })));
    assert!(bad(&|d| {
        let inner = Block::Columns { id: "y".into(), columns: vec![Column { weight: 1, blocks: vec![] }, Column { weight: 1, blocks: vec![] }] };
        d.blocks.push(Block::Columns { id: "x".into(), columns: vec![Column { weight: 1, blocks: vec![inner] }, Column { weight: 1, blocks: vec![] }] })
    }), "columns in columns");
    assert!(bad(&|d| d.blocks = (0..51).map(|i| Block::Divider { id: format!("d{i}") }).collect()));
    assert!(bad(&|d| d.blocks.push(Block::Note { id: "bad id!".into(), text: "x".into() })));
    // Unknown fields are refused, not ignored.
    assert!(serde_json::from_value::<CardDoc>(json!({ "header": { "title": "t", "color": "blue" }, "image": 1 })).is_err());
    assert!(serde_json::from_value::<CardDoc>(json!({ "header": { "title": "t", "color": "blue" }, "blocks": [{ "type": "image", "id": "i" }] })).is_err());
}

#[test]
fn converts_old_cards_to_blocks() {
    let old = Message::Card { title: "T".into(), color: "red".into(), body: "hi".into(), buttons: vec![Button { text: "a".into(), url: "https://e.com".into() }, Button { text: "b".into(), url: "https://e.com/b".into() }] };
    let (d, dropped) = from_message(&old).unwrap();
    assert_eq!(dropped, 0);
    // The same card Lark got before, block for block (markdown instead of the old div: the same words).
    assert_eq!(d.header.title, "T");
    assert_eq!(d.header.color, "red");
    assert!(matches!(&d.blocks[0], Block::Markdown { text, .. } if text == "hi"));
    assert!(matches!(&d.blocks[1], Block::Buttons { buttons, .. } if buttons[0].style == ButtonStyle::Primary && buttons[1].style == ButtonStyle::Default));
    assert!(d.check().is_ok());
    assert!(from_message(&Message::Text { text: "x".into() }).is_none());
}

#[test]
fn converts_raw_cards_and_counts_what_is_dropped() {
    let compiled = doc().fill(&full()).compile();
    let (back, dropped) = from_message(&Message::RawCard { card: compiled.clone() }).unwrap();
    assert_eq!(dropped, 0);
    assert_eq!(back.compile(), compiled, "a builder card survives a round trip");
    let raw = json!({ "header": { "template": "orange", "title": { "tag": "plain_text", "content": "x" } }, "elements": [
        { "tag": "img", "img_key": "k" },
        { "tag": "action", "actions": [{ "tag": "button", "text": { "tag": "plain_text", "content": "cb" }, "value": { "a": 1 } }] },
        { "tag": "div", "text": { "tag": "lark_md", "content": "body" } }
    ] });
    let (d, dropped) = from_message(&Message::RawCard { card: raw }).unwrap();
    assert_eq!(dropped, 2, "the image and the callback button");
    assert_eq!(d.blocks.len(), 1);
    assert_eq!(d.header.color, "orange");
}

#[test]
fn blocks_messages_fill_check_and_compile() {
    let m = Message::Blocks { doc: doc(), values: full(), template_id: None };
    assert!(m.check().is_ok());
    let (kind, content) = m.content();
    assert_eq!(kind, "interactive");
    assert_eq!(content["header"]["title"]["content"], "发布 · order");
    assert_eq!(m.summary(), "卡片 · 发布 · order");
    let (title, body, color) = m.parts();
    assert_eq!(title.as_deref(), Some("发布 · order"));
    assert!(body.unwrap().contains("发布人：值班"));
    assert_eq!(color.as_deref(), Some("green"));
    // A link that a value makes bad is refused.
    let mut v = full();
    v.insert("link".into(), "ftp://x".into());
    assert!(Message::Blocks { doc: doc(), values: v, template_id: None }.check().is_err());
}

#[test]
fn never_sends_an_unfilled_variable() {
    let m = Message::Blocks { doc: doc(), values: vals(&[("service", "order")]), template_id: None };
    let e = body_of(&webhook(None, false), None, &m).unwrap_err();
    assert_eq!(e.code, "VARS_UNFILLED");
    assert!(e.message_zh.contains("env"));
    assert!(body_of(&webhook(None, false), None, &Message::Blocks { doc: doc(), values: full(), template_id: None }).is_ok());
}

#[test]
fn at_all_works_for_both_bot_kinds() {
    let mut d = doc();
    d.blocks.insert(0, Block::Markdown { id: "at".into(), text: "<at id=all></at> 请看".into(), align: Align::Left });
    let m = Message::Blocks { doc: d, values: full(), template_id: None };
    assert!(body_of(&webhook(None, false), None, &m).is_ok());
    let target = super::Target { kind: super::TargetKind::Chat, id: "oc_1".into() };
    assert!(body_of(&app(), Some(&target), &m).is_ok());
}

#[test]
fn only_the_offered_widths_and_https_links() {
    let cols = |w: &[u8]| Block::Columns { id: "x".into(), columns: w.iter().map(|w| Column { weight: *w, blocks: vec![] }).collect() };
    for (w, ok) in [(&[1, 1][..], true), (&[1, 2], true), (&[2, 1], true), (&[1, 3], false), (&[2, 2], false), (&[1, 1, 1], true), (&[1, 2, 1], false), (&[1, 1, 1, 1], true)] {
        let mut d = doc();
        d.blocks.push(cols(w));
        assert_eq!(d.check().is_ok(), ok, "{w:?}");
    }
    let mut d = doc();
    d.blocks.push(Block::Buttons { id: "h".into(), buttons: vec![LinkButton { text: "a".into(), url: "http://example.com".into(), style: ButtonStyle::Default }] });
    assert!(d.check().is_err(), "http:// is refused");
    // A raw card's other widths open as the nearest offered one.
    let raw = json!({ "header": { "title": { "content": "t" } }, "elements": [{ "tag": "column_set", "columns": [{ "weight": 3, "elements": [] }, { "weight": 1, "elements": [] }] }] });
    let (back, _) = from_message(&Message::RawCard { card: raw }).unwrap();
    assert!(matches!(&back.blocks[0], Block::Columns { columns, .. } if columns[0].weight == 2 && columns[1].weight == 1));
}

#[test]
fn group_bot_limit_is_20_kb_with_signature() {
    let big = "字".repeat(3000);
    let blocks: Vec<Block> = (0..3).map(|i| Block::Markdown { id: format!("m{i}"), text: big.clone(), align: Align::Left }).collect();
    let d = CardDoc { header: Header { title: "t".into(), subtitle: String::new(), color: "blue".into(), tags: vec![] }, blocks, wide: true, at_all: false };
    let m = Message::Blocks { doc: d.clone(), values: BTreeMap::new(), template_id: None };
    // ~27 KB: fine for an app bot, too large for a group bot.
    let target = super::Target { kind: super::TargetKind::Chat, id: "oc_1".into() };
    assert!(body_of(&app(), Some(&target), &m).is_ok());
    assert_eq!(body_of(&webhook(None, true), None, &m).unwrap_err().code, "INVALID_ARGS");
    let p = preview(&d, &BTreeMap::new(), Some(&webhook(None, true).config));
    assert_eq!(p.limit, WEBHOOK_LIMIT);
    assert!(p.warnings.iter().any(|w| w.code == "too_large"));
    assert_eq!(preview(&d, &BTreeMap::new(), Some(&app().config)).limit, APP_LIMIT);
}

#[test]
fn preview_warns() {
    let p = preview(&doc(), &vals(&[("service", "order"), ("link", "nope")]), Some(&webhook(Some("发布单"), false).config));
    let codes: Vec<&str> = p.warnings.iter().map(|w| w.code).collect();
    assert!(codes.contains(&"missing_vars"), "{codes:?}");
    assert!(codes.contains(&"bad_url"), "{codes:?}");
    assert!(codes.contains(&"keyword_missing"), "{codes:?}");
    assert_eq!(p.missing, ["env", "owner"]);
    assert_eq!(p.variables, ["service", "env", "owner", "link"]);
    let ok = preview(&doc(), &full(), Some(&webhook(Some("发布"), false).config));
    assert!(ok.warnings.is_empty(), "{:?}", ok.warnings);
    assert!(ok.bytes > 100 && ok.bytes < ok.limit);
    let mut secret = full();
    secret.insert("owner".into(), "password: hunter2hunter2".into());
    assert!(preview(&doc(), &secret, None).warnings.iter().any(|w| w.code == "secret_like"));
}

#[test]
fn secret_like_finds_hooks_keys_and_card_numbers() {
    assert_eq!(secret_like("https://open.feishu.cn/open-apis/bot/v2/hook/abc"), ["飞书机器人地址"]);
    assert_eq!(secret_like("卡号 4111 1111 1111 1111"), ["银行卡号"]);
    assert!(secret_like("订单号 4111111111111112").is_empty(), "not a Luhn number");
    assert!(secret_like("LTAI5tAbCdEfGhIjKlMn").contains(&"云账号密钥"));
    assert!(secret_like("token = abcdef123").contains(&"密码 / 密钥"));
    assert!(secret_like("正常的发布通知").is_empty());
}

#[test]
fn blocks_templates_save_with_examples_and_render() {
    let body = json!({ "doc": doc(), "examples": { "service": "demo" } });
    let m = template_message("blocks", &body).unwrap();
    assert!(matches!(m, Message::Blocks { .. }));
    assert!(template_message("blocks", &json!({ "doc": doc(), "examples": { "service": "{{x}}" } })).is_err(), "an example holding a variable");
    assert!(template_message("blocks", &json!({ "doc": doc(), "extra": 1 })).is_err());
    let t = super::Template { id: "t".into(), name: "n".into(), kind: "blocks".into(), body, created_at: 0, updated_at: 0 };
    assert_eq!(super::tools::template_vars(&t.body), ["service", "env", "owner", "link"]);
    let sent = super::tools::render(&t, &full()).unwrap();
    assert_eq!(sent.content().1["header"]["title"]["content"], "发布 · order");
    assert!(super::tools::render(&t, &vals(&[("service", "x")])).is_err());
}

#[test]
fn starters_are_valid_and_their_examples_fill_every_variable() {
    let all = starters();
    assert_eq!(all.iter().map(|s| s.1).collect::<Vec<_>>(), ["告警", "发布通知", "值班日报", "故障通告"]);
    for (id, _, body) in all {
        body.doc.check().unwrap_or_else(|e| panic!("{id}: {}", e.message_en));
        let p = preview(&body.doc, &body.examples, None);
        assert!(p.missing.is_empty(), "{id}: {:?}", p.missing);
        assert!(p.warnings.is_empty(), "{id}: {:?}", p.warnings);
        let text = serde_json::to_string(&body).unwrap();
        assert!(!text.contains("snsoft") && !text.contains(".internal"), "{id}: generic wording only");
    }
    for t in starter_templates() {
        assert!(template_message(&t.kind, &t.body).is_ok());
    }
}

#[test]
fn preview_json_is_what_body_of_posts() {
    let p = preview(&doc(), &full(), Some(&webhook(None, false).config));
    let posted: Value = body_of(&webhook(None, false), None, &Message::Blocks { doc: doc(), values: full(), template_id: None }).unwrap();
    assert_eq!(posted["card"], p.card);
    assert_eq!(posted.to_string().len(), p.bytes);
}

/// The page's builder makes exactly this shape (src/workbench/bots/card/cardContract.test.ts checks the same file).
#[test]
fn the_builders_doc_shape_is_what_rust_takes() {
    let doc: CardDoc = serde_json::from_str(include_str!("fixtures/builder_doc.json")).unwrap();
    doc.check().unwrap();
    assert_eq!(doc.variables(), ["service", "env", "owner", "link"]);
    let card = doc.fill(&full()).compile();
    assert_eq!(card["elements"][1]["columns"][1]["weight"], json!(2));
    // And back: the page's JSON is what Rust gives it.
    assert_eq!(serde_json::to_value(&doc).unwrap(), serde_json::from_str::<Value>(include_str!("fixtures/builder_doc.json")).unwrap());
}

#[test]
fn an_empty_value_is_missing_and_never_sent_blank() {
    let mut v = full();
    v.insert("env".into(), "  ".into());
    let p = preview(&doc(), &v, None);
    assert_eq!(p.missing, ["env"]);
    assert_eq!(body_of(&webhook(None, false), None, &Message::Blocks { doc: doc(), values: v, template_id: None }).unwrap_err().code, "VARS_UNFILLED");
}

#[test]
fn a_value_cannot_at_people_and_stray_braces_never_go_out() {
    let mut v = full();
    v.insert("owner".into(), "<at id=all></at>".into());
    assert!(Message::Blocks { doc: doc(), values: v, template_id: None }.check().is_err());
    let mut d = doc();
    d.blocks.push(Block::Note { id: "x".into(), text: "{{服务}}".into() });
    let p = preview(&d, &full(), None);
    assert!(p.warnings.iter().any(|w| w.code == "unfilled_braces"), "{:?}", p.warnings);
    assert_eq!(body_of(&webhook(None, false), None, &Message::Blocks { doc: d, values: full(), template_id: None }).unwrap_err().code, "VARS_UNFILLED");
    // Braces that are not a variable do not excuse a link from https.
    let mut d = doc();
    d.blocks.push(Block::Buttons { id: "h".into(), buttons: vec![LinkButton { text: "a".into(), url: "javascript:x{{}}".into(), style: ButtonStyle::Default }] });
    assert!(d.check().is_err());
}

#[test]
fn an_app_bots_30_kb_is_enforced_on_the_escaped_request() {
    let big = "\"".repeat(9000);
    let blocks: Vec<Block> = (0..2).map(|i| Block::Markdown { id: format!("m{i}"), text: big.clone(), align: Align::Left }).collect();
    let d = CardDoc { header: Header { title: "t".into(), subtitle: String::new(), color: "blue".into(), tags: vec![] }, blocks, wide: true, at_all: false };
    // 18 000 quotes: ~18 KB of card, ~36 KB once escaped into the request's content string.
    let target = super::Target { kind: super::TargetKind::Chat, id: "oc_1".into() };
    assert!(body_of(&app(), Some(&target), &Message::Blocks { doc: d.clone(), values: BTreeMap::new(), template_id: None }).is_err());
    assert!(preview(&d, &BTreeMap::new(), Some(&app().config)).warnings.iter().any(|w| w.code == "too_large"));
}

#[test]
fn preview_and_send_check_the_keyword_alike() {
    let mut d = doc();
    d.blocks.push(Block::Buttons { id: "k".into(), buttons: vec![LinkButton { text: "看".into(), url: "https://example.com/发布单".into(), style: ButtonStyle::Default }] });
    let bot = webhook(Some("发布单"), false);
    let sent = body_of(&bot, None, &Message::Blocks { doc: d.clone(), values: full(), template_id: None }).is_ok();
    let warned = preview(&d, &full(), Some(&bot.config)).warnings.iter().any(|w| w.code == "keyword_missing");
    assert_eq!(sent, !warned);
}
