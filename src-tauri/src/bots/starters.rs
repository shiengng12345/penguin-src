//! The four starter templates (告警, 发布通知, 值班日报, 故障通告) of 卡片积木: shown in the builder and to the AI,
//! saved only when the owner saves one. Generic wording, no real hosts.
use std::collections::BTreeMap;

use super::blocks::{Block, BlocksBody, ButtonStyle, CardDoc, Column, Field, Header, LinkButton, Tag, Align};

// --- the four starter templates (shown in the builder and to the AI; nothing is saved until the owner saves) --------

fn md(id: &str, text: &str) -> Block {
    Block::Markdown { id: id.into(), text: text.into(), align: Align::Left }
}

fn fields(id: &str, pairs: &[(&str, &str)]) -> Block {
    Block::Fields { id: id.into(), fields: pairs.iter().map(|(k, v)| Field { key: (*k).into(), value: (*v).into() }).collect(), short: true }
}

fn link(text: &str, url: &str, style: ButtonStyle) -> LinkButton {
    LinkButton { text: text.into(), url: url.into(), style }
}

fn header(title: &str, color: &str, tags: &[(&str, &str)]) -> Header {
    Header { title: title.into(), subtitle: String::new(), color: color.into(), tags: tags.iter().map(|(t, c)| Tag { text: (*t).into(), color: (*c).into() }).collect() }
}

fn ex(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect()
}

/// id, name, body. Generic wording, no real hosts.
pub fn starters() -> Vec<(&'static str, &'static str, BlocksBody)> {
    vec![
        (
            "starter_alert",
            "告警",
            BlocksBody {
                doc: CardDoc {
                    header: header("{{level}} · {{alert}}", "red", &[("{{env}}", "red")]),
                    blocks: vec![
                        md("a1", "**{{summary}}**"),
                        fields("a2", &[("服务", "{{service}}"), ("开始", "{{started}}"), ("持续", "{{lasted}}"), ("规则", "{{rule}}")]),
                        Block::Divider { id: "a3".into() },
                        Block::Buttons { id: "a4".into(), buttons: vec![link("打开详情", "{{link}}", ButtonStyle::Primary)] },
                        Block::Note { id: "a5".into(), text: "由 Penguin 告警推送发出".into() },
                    ],
                    wide: true,
                    at_all: false,
                },
                examples: ex(&[("level", "严重"), ("alert", "接口错误率升高"), ("env", "测试环境"), ("summary", "过去 5 分钟错误率 12%"), ("service", "order-service"), ("started", "14:31"), ("lasted", "6 分钟"), ("rule", "错误率 > 5%"), ("link", "https://example.com/alert")]),
            },
        ),
        (
            "starter_release",
            "发布通知",
            BlocksBody {
                doc: CardDoc {
                    header: header("发布 · {{service}} {{version}}", "green", &[("{{env}}", "green")]),
                    blocks: vec![
                        md("r1", "{{service}} 的 {{version}} 已经发布到 {{env}}。"),
                        fields("r2", &[("发布人", "{{owner}}"), ("时间", "{{time}}")]),
                        md("r3", "**改了什么**\n{{changes}}"),
                        Block::Buttons { id: "r4".into(), buttons: vec![link("查看改动", "{{link}}", ButtonStyle::Primary)] },
                    ],
                    wide: true,
                    at_all: false,
                },
                examples: ex(&[("service", "order-service"), ("version", "v1.2.3"), ("env", "测试环境"), ("owner", "值班同学"), ("time", "2026-11-29 20:00"), ("changes", "- 修好下单超时\n- 日志更清楚"), ("link", "https://example.com/changes")]),
            },
        ),
        (
            "starter_daily",
            "值班日报",
            BlocksBody {
                doc: CardDoc {
                    header: header("值班日报 · {{date}}", "blue", &[]),
                    blocks: vec![
                        Block::Columns {
                            id: "d1".into(),
                            columns: vec![
                                Column { weight: 1, blocks: vec![md("d2", "**告警**\n{{alerts}} 条")] },
                                Column { weight: 1, blocks: vec![md("d3", "**发布**\n{{releases}} 次")] },
                                Column { weight: 1, blocks: vec![md("d4", "**故障**\n{{incidents}} 起")] },
                            ],
                        },
                        Block::Divider { id: "d5".into() },
                        md("d6", "**要注意的**\n{{notes}}"),
                        Block::Note { id: "d7".into(), text: "值班人：{{oncall}}".into() },
                    ],
                    wide: true,
                    at_all: false,
                },
                examples: ex(&[("date", "11月29日"), ("alerts", "3"), ("releases", "2"), ("incidents", "0"), ("notes", "- 明天上午有数据库维护"), ("oncall", "值班同学")]),
            },
        ),
        (
            "starter_incident",
            "故障通告",
            BlocksBody {
                doc: CardDoc {
                    header: header("故障通告 · {{title}}", "orange", &[("{{status}}", "orange")]),
                    blocks: vec![
                        md("i1", "**影响**：{{impact}}"),
                        fields("i2", &[("开始", "{{started}}"), ("负责人", "{{owner}}"), ("级别", "{{level}}"), ("下次更新", "{{next}}")]),
                        md("i3", "**现在的进展**\n{{progress}}"),
                        Block::Buttons { id: "i4".into(), buttons: vec![link("故障详情", "{{link}}", ButtonStyle::Danger)] },
                    ],
                    wide: true,
                    at_all: false,
                },
                examples: ex(&[("title", "部分用户下单失败"), ("status", "处理中"), ("impact", "约 5% 的下单请求失败"), ("started", "14:20"), ("owner", "值班同学"), ("level", "P2"), ("next", "15:00"), ("progress", "已找到原因，正在回滚"), ("link", "https://example.com/incident")]),
            },
        ),
    ]
}

/// The starters as templates (the page's 示例 and the AI's list).
pub fn starter_templates() -> Vec<super::Template> {
    starters().into_iter().map(|(id, name, body)| super::Template { id: id.into(), name: name.into(), kind: "blocks".into(), body: serde_json::to_value(body).unwrap_or_default(), created_at: 0, updated_at: 0 }).collect()
}
