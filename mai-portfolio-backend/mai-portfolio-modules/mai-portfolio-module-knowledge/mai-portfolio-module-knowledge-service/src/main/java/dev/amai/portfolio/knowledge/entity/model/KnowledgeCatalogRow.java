package dev.amai.portfolio.knowledge.entity.model;

/** 公开博客目录的一行：文章标识、正式标题、摘要及一个标签，没有标签时 tag 为空。 */
public record KnowledgeCatalogRow(
        //文档 ID
        long documentId,

        //正式正文标题
        String title,

        //正式正文标签名称
        String tag,

        //文章路由标识
        String slug,

        //正式正文摘要
        String summary) {}
