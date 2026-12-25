package dev.amai.portfolio.blog.service;

import dev.amai.portfolio.blog.entity.request.*;
import dev.amai.portfolio.blog.entity.vo.*;
import dev.amai.portfolio.blog.enums.BlogAction;
import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.common.ViewPageVO;
import dev.amai.portfolio.document.entity.domain.Document;
import java.util.List;
import org.springframework.web.multipart.MultipartFile;

/** 博客权限、可见性与文档流程编排，不重复实现文件上传或正文持久化。 */
public interface BlogService {
    ViewPageVO<BlogCardVo> list(ContentListRequest request);

    BlogVo get(long id);

    PublicBlogVo publicById(long id);

    PublicBlogVo publicArticle(String slug);

    /**
     * 按文章和访客记录公开文章浏览量，8 小时内去重，Redis 或数据库故障时按 Fail-Open 降级。
     * @param sameOrigin 由请求头 {@code Sec-Fetch-Site: same-origin} 判定
     * @param remoteAddr 由容器解析的可信客户端 IP，仅在当前请求没有 Sa-Token 登录身份时用于去重
     * @return 计入时返回递增后的浏览量，跳过时返回 {@code null}（非同源、文章不存在或未公开、8 小时内重复、匿名 IP 缺失或故障降级），区别于零次浏览
     */
    Long recordPublicView(String slug, boolean sameOrigin, String remoteAddr);

    /**
     * 读取公开正式文章的元数据。例如传入 ["site-guide"] 只读取该标识对应的公开文章。
     * @param slugs 已校验的文章标识，null 读取最近文章，空列表返回空结果
     * @return 公开文章元数据，缺失或不可公开访问的标识自动省略
     */
    List<BlogMetaVo> publicMeta(List<String> slugs);

    BlogVo create(BlogRequest request);

    BlogVo saveContent(long id, BlogContentRequest request);

    BlogVo saveProperties(long id, BlogPropertiesRequest request);

    BlogVo importDocument(MultipartFile file, List<MultipartFile> resources,
            boolean remoteRightsConfirmed, List<Long> tagIds, String requestId);

    BlogVo transition(long id, BlogRevisionRequest request, BlogAction action);

    void delete(long id, BlogRevisionRequest request);

    AuthorizedExport exportDocument(long id, String view);

    /** 版本和受众一起返回，控制器无需再次解释请求参数。 */
    record AuthorizedExport(
            // 已校验下载权限的内容槽位
            Document document,

            // 管理导出使用私有媒体授权
            boolean manage) {}
}
