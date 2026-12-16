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

    /**
     * 站长公开个人资料与联系渠道投影，供站内 MCP 只读查询使用。
     */
    record Profile(
            // 站长公开展示昵称
            String displayName,

            // 一句话头衔或定位简介
            String headline,

            // 完整公开个人介绍正文
            String intro,

            // 公开 GitHub 主页地址
            String githubUrl,

            // 已公开展示的联系邮箱
            String email,

            // 公开展示的技术栈名称列表
            List<String> techStack) {}

    /**
     * 单个公开项目的完整卡片投影，仅包含已发布的公开外链与详情。
     */
    record Project(
            // 项目唯一公开路径标识
            String slug,

            // 项目标题
            String title,

            // 项目一句话摘要
            String summary,

            // 个人在项目中的核心贡献说明
            String contribution,

            // 项目成果与产出说明
            String outcome,

            // 项目时间段展示文案
            String timeLabel,

            // 关联技术标签名称列表
            List<String> tags,

            // 当前公开可访问的外部链接列表
            List<Link> links) {}

    /**
     * 公开项目附带的单条外部链接项。
     */
    record Link(
            // 链接类型编码（如源码仓库、在线演示等）
            String type,

            // 链接展示名称
            String label,

            // 外部目标地址
            String url) {}
}
