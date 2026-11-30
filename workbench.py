"""Compile supported Chinese questions to parameterized, read-only SQLite reports."""

from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from time import perf_counter

DATA = Path(__file__).resolve().parent / "data"
MAX_QUESTION = 180
SQLITE = "SQLite"

EXAMPLES = [
    "2025年1月销售额是多少？",
    "2025年每月收入",
    "2025年1月至3月商品销量前3名",
    "2025年2月退款金额",
    "2025年1月至3月地区销售额排名",
    "2025年按地区销售额",
    "2025年3月完成订单数",
]


class QuestionError(ValueError):
    """An unsupported or invalid question, with a message safe to show in the UI."""


@dataclass(frozen=True)
class Period:
    start: date
    end: date

    @property
    def params(self) -> tuple[str, str]:
        return self.start.isoformat(), self.end.isoformat()

    @property
    def definition(self) -> str:
        return f"按下单日期：{self.start}（含）至 {self.end}（不含）。"


@dataclass(frozen=True)
class Column:
    key: str
    label: str
    format: str = "text"

    def describe(self) -> dict[str, str]:
        return {"key": self.key, "label": self.label, "format": self.format}


@dataclass(frozen=True)
class ChartSpec:
    type: str
    x_axis: str
    y_axis: str
    title: str
    horizontal: bool = False

    def describe(self) -> dict[str, str | bool]:
        return {"type": self.type, "x_axis": self.x_axis, "y_axis": self.y_axis, "title": self.title, "horizontal": self.horizontal}


@dataclass(frozen=True)
class Report:
    title: str
    sql: str
    params: tuple[str | int, ...]
    columns: tuple[Column, ...]
    assumptions: tuple[str, ...]
    chart: ChartSpec


MONTH = re.compile(r"(20[0-9]{2})(?:年([0-9]{1,2})月|-([0-9]{2}))")
YEAR = re.compile(r"(20[0-9]{2})年")
MONTH_ONLY = re.compile(r"([0-9]{1,2})月")
RANGE_MARK = re.compile(r"[至到~—]")
MONTHLY = re.compile(r"(?:按月|每月|月度)(?:统计)?")
REGIONAL = re.compile(r"(?:按|各)(?:地区|区域)(?:统计)?")
TOP_PRODUCTS = re.compile(r"(?:(?:商品|产品)(?:销量|销售量)前([0-9]{1,2})(?:名|个)?|(?:销量|销售量)前([0-9]{1,2})(?:名|个)?的(?:商品|产品))")
RANK_PRODUCTS = re.compile(r"(?:商品|产品)(?:销量|销售量)(?:排行榜?|排名)")

REVENUE = Column("revenue", "销售额（元）", "money")
ORDERS = Column("completed_orders", "完成订单数", "integer")
REFUND_COUNT = Column("refunded_orders", "退款订单数", "integer")
REFUND_AMOUNT = Column("refunded_amount", "退款金额（元）", "money")
REFUNDED_COUNT_MONTH = Column("refunded_month_orders", "月度退款订单数", "integer")
REFUNDED_AMOUNT_MONTH = Column("refunded_month_amount", "月度退款金额（元）", "money")
MONTH_COL = Column("month", "月份")
REGION = Column("region", "客户地区")
PRODUCT = Column("product", "商品")
QUANTITY = Column("quantity", "销量（件）", "integer")
REGION_COUNT = Column("region_orders", "完成订单数", "integer")

INCOME_RULE = "销售额按已完成订单的总额计算；已全额退款、已取消订单均不计入。"
REFUND_RULE = "只统计已全额退款的订单，金额取该订单总额；按下单日期而非退款日期，不支持部分退款。"
PRODUCT_RULE = "销量只统计已完成订单的商品件数；商品销售额按明细的件数 × 成交单价汇总。"
COUNT_RULE = "仅统计已完成订单；每张订单计一次。"
REGION_RULE = "按客户资料中的地区归属汇总，不是收货地址。"
MONTH_RULE = "按自然月分组；没有符合当前指标的订单的月份不补零。"


def _month_date(year: int, month: int) -> date:
    if not 1 <= month <= 12:
        raise QuestionError("月份必须在 1 到 12 之间。")
    return date(year, month, 1)


def _month_parts(match: re.Match[str]) -> tuple[int, int]:
    return int(match[1]), int(match[2] or match[3])


def _after_month(month: date) -> date:
    return date(month.year + 1, 1, 1) if month.month == 12 else date(month.year, month.month + 1, 1)


def _split_period(text: str) -> tuple[Period | None, str]:
    first = MONTH.match(text)
    if first:
        start = _month_date(*_month_parts(first))
        remaining = text[first.end():]
        separator = RANGE_MARK.match(remaining)
        if separator:
            remainder = remaining[separator.end():]
            last = MONTH.match(remainder)
            if last:
                last_month = _month_date(*_month_parts(last))
            else:
                last = MONTH_ONLY.match(remainder)
                if not last:
                    raise QuestionError("请写明结束月份，例如 2025年1月至3月销售额。")
                last_month = _month_date(start.year, int(last[1]))
            if last_month < start:
                raise QuestionError("结束月份早于开始月份；跨年请写出结束年份。")
            return Period(start, _after_month(last_month)), remainder[last.end():].removeprefix("的")
        return Period(start, _after_month(start)), remaining.removeprefix("的")
    year_match = YEAR.match(text)
    if year_match:
        year = int(year_match[1])
        return Period(date(year, 1, 1), date(year + 1, 1, 1)), text[year_match.end():].removeprefix("的")
    return None, text


def _filters(status: str, period: Period | None) -> tuple[str, tuple[str | int, ...]]:
    # Status is selected by the report, not taken from the question. Dates are bound values.
    where = f"WHERE o.status = '{status}'"
    if period:
        where += "\n  AND o.order_date >= ? AND o.order_date < ?"
    return where, period.params if period else ()


def _generate(question: object) -> Report:
    if not isinstance(question, str) or not question.strip():
        raise QuestionError("请输入一个中文统计问题。")
    if len(question) > MAX_QUESTION:
        raise QuestionError(f"问题最多 {MAX_QUESTION} 个字符。")

    text = re.sub(r"\s+", "", unicodedata.normalize("NFKC", question)).rstrip("?。!")
    text = re.sub(r"^(?:请问|(?:请)?帮我(?:查一下|查询|统计|看看)?|(?:请)?(?:查一下|查询|统计))", "", text, count=1)
    text = re.sub(r"(?:销量前(?:[0-9]{1,2})(?:名|个)?|前[0-9]{1,2}(?:名|个)?的(?:商品|产品))", lambda m: m.group().replace("名", "").replace("个", ""), text)
    text = re.sub(r"(?:是多少|有多少|多少|是多少呢|是多少元|多少元|是几单|有哪些|吗|呢)$", "", text)
    # Accept grouping on either side of the date prefix, never ignore an unrecognized qualifier.
    monthly = MONTHLY.match(text)
    regional = REGIONAL.match(text)
    if group := monthly or regional:
        text = text[group.end():]
    period, text = _split_period(text)
    if not (monthly or regional):
        monthly = MONTHLY.match(text)
        regional = REGIONAL.match(text)
        if group := monthly or regional:
            text = text[group.end():]

    period_rule = period.definition if period else "未指定时间，使用演示数据中的全部下单日期。"
    regional_qualifier = re.match(r"^(?:(?:客户)?(?:地区|区域)(?:销售额|销售金额|收入)(?:排名|排行)|(?:销售额|销售金额|收入)(?:地区|区域)(?:排名|排行))$", text)
    if regional_qualifier and not (monthly or regional):
        return _generate_region_rank(period, period_rule)
    rank = RANK_PRODUCTS.fullmatch(text)
    top = TOP_PRODUCTS.fullmatch(text)
    best = text in {"哪个商品卖得最好", "什么商品卖得最好", "卖得最好的商品", "销量最高的商品"}
    if not (monthly or regional) and (rank or top or best):
        limit = 1 if best else int(top[1] or top[2]) if top else None
        if limit is not None and not 1 <= limit <= 20:
            raise QuestionError("商品排行的前 N 名只支持 1 到 20。")
        where, params = _filters("completed", period)
        sql = (
            "SELECT p.name AS product, SUM(oi.quantity) AS quantity,\n"
            "       SUM(oi.quantity * oi.unit_cents) / 100.0 AS revenue\n"
            "FROM orders AS o\n"
            "JOIN order_items AS oi ON oi.order_id = o.id\n"
            "JOIN products AS p ON p.id = oi.product_id\n"
            f"{where}\n"
            "GROUP BY p.id, p.name\n"
            "ORDER BY quantity DESC, revenue DESC, p.id ASC"
        )
        if limit is not None:
            sql += "\nLIMIT ?"
            params += (limit,)
        title = f"商品销量前 {limit} 名" if limit else "商品销量排行"
        chart = ChartSpec("bar", PRODUCT.key, QUANTITY.key, "商品销量排行", True)
        return Report(title, sql, params, (PRODUCT, QUANTITY, REVENUE), (
            period_rule, PRODUCT_RULE, "先按销量、再按商品销售额降序；仍相同则按商品编号升序。",
        ), chart)

    joins = ""
    group_by = ""
    grouping = ""
    if text in {"收入", "销售额", "销售金额", "营业额", "已完成订单销售额"}:
        status, title, rule = "completed", "销售额", INCOME_RULE
        columns = (REVENUE, ORDERS)
        fields = ["COALESCE(SUM(o.total_cents), 0) / 100.0 AS revenue", "COUNT(*) AS completed_orders"]
    elif text in {"退款", "退款金额", "退款订单数", "退款笔数", "退款订单数量", "退款数量"} and (not regional or monthly):
        status, title, rule = "refunded", "全额退款", REFUND_RULE
        columns = (REFUND_COUNT, REFUND_AMOUNT)
        fields = ["COUNT(*) AS refunded_orders", "COALESCE(SUM(o.total_cents), 0) / 100.0 AS refunded_amount"]
    elif not regional and text in {"完成订单数", "已完成订单数", "完成订单数量", "完成了几单", "完成订单"}:
        status, title, rule = "completed", "完成订单数", COUNT_RULE
        columns = (ORDERS,)
        fields = ["COUNT(*) AS completed_orders"]
    else:
        raise QuestionError("未命中支持的统计口径或包含未支持的条件。请参考示例，使用明确的年份、月份或月份区间。")

    if monthly:
        columns = (MONTH_COL,) + columns
        fields.insert(0, "strftime('%Y-%m', o.order_date) AS month")
        group_by = "\nGROUP BY month\nORDER BY month"
        title, grouping = "按月" + title, MONTH_RULE
    elif regional:
        joins = "\nJOIN customers AS c ON c.id = o.customer_id"
        columns = (REGION,) + columns
        fields.insert(0, "c.region AS region")
        group_by = "\nGROUP BY c.region\nORDER BY revenue DESC, c.region ASC"
        title, grouping = "按地区销售额", REGION_RULE

    where, params = _filters(status, period)
    sql = "SELECT " + ",\n       ".join(fields) + f"\nFROM orders AS o{joins}\n{where}{group_by}"
    assumptions = (period_rule, rule) + ((grouping,) if grouping else ())
    chart_type = "line" if monthly else "bar" if regional else "kpi"
    chart_x = MONTH_COL.key if monthly else REGION.key if regional else ""
    chart_y = REVENUE.key if "销售" in title or "收入" in title else REFUND_AMOUNT.key if "退款" in title else ORDERS.key
    if "退款" in text and ("数" in text or "笔" in text):
        chart_y = REFUND_COUNT.key
    chart = ChartSpec(chart_type, chart_x, chart_y, title, bool(regional))
    return Report(title, sql, params, columns, assumptions, chart)


def _generate_region_rank(period: Period | None, period_rule: str) -> Report:
    where, params = _filters("completed", period)
    sql = (
        "SELECT c.region AS region, COALESCE(SUM(o.total_cents), 0) / 100.0 AS revenue, COUNT(o.id) AS completed_orders\n"
        "FROM customers AS c\n"
        "LEFT JOIN orders AS o ON o.customer_id = c.id\n"
        "  AND o.status = 'completed'\n"
        + ("  AND o.order_date >= ? AND o.order_date < ?\n" if period else "")
        + "GROUP BY c.region\nORDER BY revenue DESC, c.region ASC"
    )
    # Rank regions from master data; keeping the status/date predicates in LEFT JOIN
    # preserves customer regions with no completed orders in the selected period.
    return Report("地区销售额排行", sql, params, (REGION, REVENUE, ORDERS), (
        period_rule, INCOME_RULE, REGION_RULE,
        "包含订单数为零的客户地区；排名按销售额降序，地区名称升序打破并列。",
    ), ChartSpec("bar", REGION.key, REVENUE.key, "地区销售额排行", True))


def schema() -> str:
    return (DATA / "schema.sql").read_text(encoding="utf-8")


def create_demo(path: Path) -> None:
    with closing(sqlite3.connect(path)) as connection:
        connection.executescript(schema() + (DATA / "retail.sql").read_text(encoding="utf-8"))


def explain(connection: sqlite3.Connection, report: Report) -> list[dict]:
    return [
        {"id": node, "parent": parent, "detail": detail}
        for node, parent, _, detail in connection.execute("EXPLAIN QUERY PLAN " + report.sql, report.params)
    ]


def _tips(plan: list[dict]) -> list[str]:
    details = [step["detail"] for step in plan]
    tips = []
    if any("idx_orders_status_date" in step and step.startswith("SEARCH") for step in details):
        tips.append("订单查询用了 (status, order_date) 复合索引；日期范围直接比较原始列，便于索引缩小扫描范围。")
    if any(step.startswith("SCAN") for step in details):
        tips.append("计划出现 SCAN，可能是扫描表或索引。小表不一定要优化；大表请用有代表性的数据测量。")
    if any("TEMP B-TREE" in step for step in details):
        tips.append("分组或排序用了临时 B 树。若大数据量下反复查询，可评估缩小时间范围或预聚合。")
    tips.append("耗时只含 SELECT 与取回结果，不含连接建立或执行计划；演示耗时不能代表生产库。")
    return tips


def answer(path: Path, question: object) -> dict:
    report = _generate(question)
    # Open only this request's database handle in SQLite's read-only mode.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA query_only = ON")
        started = perf_counter()
        rows = [dict(row) for row in connection.execute(report.sql, report.params)]
        elapsed = (perf_counter() - started) * 1000
        plan = explain(connection, report)
    return {
        "question": str(question).strip(), "title": report.title, "sql": report.sql, "params": list(report.params),
        "dialect": SQLITE, "assumptions": list(report.assumptions), "chart": report.chart.describe(),
        "columns": [col.describe() for col in report.columns], "rows": rows,
        "query_plan": plan, "elapsed_ms": round(elapsed, 4), "tips": _tips(plan),
    }


def _table(name: str, description: str, columns: list[tuple[str, str, str]]) -> dict:
    return {
        "name": name, "description": description,
        "columns": [{"name": n, "type": t, "description": d} for n, t, d in columns],
    }


CATALOG = {
    "dialect": SQLITE, "version": sqlite3.sqlite_version, "dataset": "零售订单演示库（10 笔订单，4 件商品，4 个客户）",
    "examples": EXAMPLES,
    "rules": [
        {"name": "销售额", "definition": INCOME_RULE},
        {"name": "全额退款", "definition": REFUND_RULE},
        {"name": "商品销量", "definition": PRODUCT_RULE},
        {"name": "地区", "definition": REGION_RULE},
        {"name": "日期与分组", "definition": "支持 2000–2099 年的年份、具体月份或含首尾的月份区间。" + MONTH_RULE},
    ],
    "tables": [
        _table("orders", "订单事实表 · 每笔订单一行", [
            ("id", "INTEGER", "订单主键"), ("customer_id", "INTEGER", "关联 customers.id"),
            ("order_date", "TEXT", "下单日期，YYYY-MM-DD"),
            ("status", "TEXT", "completed（完成）、refunded（全额退款）、cancelled（取消）"),
            ("total_cents", "INTEGER", "订单总额，单位为分"),
        ]),
        _table("order_items", "订单明细表 · 订单和商品的组合唯一", [
            ("order_id", "INTEGER", "关联 orders.id"), ("product_id", "INTEGER", "关联 products.id"),
            ("quantity", "INTEGER", "购买件数"), ("unit_cents", "INTEGER", "成交单价，单位为分"),
        ]),
        _table("products", "商品维表", [
            ("id", "INTEGER", "商品主键"), ("name", "TEXT", "商品名称"), ("category", "TEXT", "商品分类"),
        ]),
        _table("customers", "客户维表", [
            ("id", "INTEGER", "客户主键"), ("name", "TEXT", "演示客户名称"), ("region", "TEXT", "客户地区"),
        ]),
    ],
}


def checks(path: Path) -> dict:
    fixtures = json.loads((DATA / "checks.json").read_text(encoding="utf-8"))
    cases = []
    for fixture in fixtures:
        question, expected = fixture["question"], fixture["expected"]
        try:
            actual = answer(path, question)["rows"]
        except QuestionError:
            actual = "不支持"
        cases.append({"question": question, "passed": actual == expected, "expected": expected, "actual": actual})
    return {
        "passed": sum(case["passed"] for case in cases), "total": len(cases), "cases": cases,
        "source": "用固定演示数据和手工核算的预期结果做比对，不是规则引擎自评。",
    }
