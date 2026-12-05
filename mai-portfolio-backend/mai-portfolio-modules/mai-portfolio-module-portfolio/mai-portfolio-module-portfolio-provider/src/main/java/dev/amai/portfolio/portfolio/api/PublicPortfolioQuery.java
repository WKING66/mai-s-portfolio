package dev.amai.portfolio.portfolio.api;

import java.util.List;

/** 供站内 MCP 使用的只读公开投影。资料和项目均复用网站当前公开视图。 */
public interface PublicPortfolioQuery {
    /** 返回站长公开展示的个人资料和联系渠道，例如昵称和已公开的邮箱。 */
    Profile profile();

    /**
     * 查询至多 20 个已发布的项目，只返回当前公开外链。
     *
     * @param keyword 可选搜索词，调用方保证最多 120 字。例如用公开项目标题筛选
     * @return 按公开列表顺序排列的卡片
     */
    List<Project> projects(String keyword);

    record Profile(
            String displayName,

            String headline,

            String intro,

            String githubUrl,

            String email,

            List<String> techStack) {}

    record Project(
            String slug,

            String title,

            String summary,

            String contribution,

            String outcome,

            String timeLabel,

            List<String> tags,

            List<Link> links) {}

    record Link(
            String type,

            String label,

            String url) {}
}
