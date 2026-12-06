package dev.amai.portfolio.common.event;

/**
 * 公开站点内容目录可能发生变化的事务内信号。
 * 项目、站长资料等公开内容模块与本模块无业务依赖，因此事件放在公共契约里，
 * 由消费者在提交后使只读目录快照失效；具体变化内容由消费者重新查询当前公开视图。
 */
public record PublicSiteCatalogChanged() {}
