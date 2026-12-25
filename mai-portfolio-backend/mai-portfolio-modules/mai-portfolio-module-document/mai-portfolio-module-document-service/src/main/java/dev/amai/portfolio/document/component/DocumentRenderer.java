package dev.amai.portfolio.document.component;

import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.document.api.DocumentResourceViewService;
import dev.amai.portfolio.document.convert.DocumentConvert;
import dev.amai.portfolio.document.entity.domain.Document;
import dev.amai.portfolio.document.entity.domain.DocumentResource;
import dev.amai.portfolio.document.entity.vo.DocumentResourceVo;
import dev.amai.portfolio.document.enums.*;
import dev.amai.portfolio.markdown.MarkdownProcessor;
import dev.amai.portfolio.web.exception.*;
import java.util.*;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;

/** 资源投影和导出引用替换；URL 是派生结果，绝不回写正文。 */
@Component
public class DocumentRenderer implements DocumentResourceViewService {
    /** 缺失资源仅生成无效占位，不把内部 resource:// 协议或原始来源交给浏览器请求。 */
    private static final String UNAVAILABLE_RESOURCE_DESTINATION = "#resource-unavailable";

    private final AssetQueryService assetQueryService;

    private final java.net.URI origin;

    public DocumentRenderer(AssetQueryService assetQueryService,
            @org.springframework.beans.factory.annotation.Value("${portfolio.site-origin}") String configured) {
        this.origin = PublicDocument.origin(configured);
        this.assetQueryService = assetQueryService;
    }

    public String siteOrigin() {
        return origin.resolve("/").toString().replaceFirst("/$", "");
    }

    @Override
    public String publicMarkdown(Document document) {
        return project(document, publicAssets(List.of(document)));
    }

    @Override
    public Set<Long> publicIds(List<Document> candidates) {
        Map<Long, AssetResourceData> assets = publicAssets(candidates);
        Set<Long> visible = new HashSet<>();
        for (Document candidate : candidates) {
            try {
                project(candidate, assets);
                visible.add(candidate.id());
            } catch (ApiException failure) {
                if (failure.code() != ApiErrorCode.NOT_FOUND) {
                    throw failure;
                }
            }
        }
        return visible;
    }

    private Map<Long, AssetResourceData> publicAssets(List<Document> candidates) {
        Set<Long> ids = candidates.stream()
                .flatMap(candidate -> candidate.resources().stream())
                .map(DocumentResource::assetId)
                .filter(Objects::nonNull)
                .collect(Collectors.toSet());
        return assetQueryService.findReady(ids, AssetView.PUBLIC);
    }

    private String project(Document document, Map<Long, AssetResourceData> assets) {
        var paths = new HashMap<String, String>();
        for (var resource : resources(document, false, assets)) {
            requirePublicMedia(resource);
            paths.put(resource.key(), resource.resourceUrl());
        }
        return publicOutput(document, paths, false).markdown();
    }

    public void requirePublicMedia(DocumentResourceVo resource) {
        if (resource.status() != ResourceStatus.READY || resource.resourceUrl() == null
                || !resource.resourceUrl().matches("/api/v1/media/public/" + resource.assetId() + "/[0-9a-f]{32}")) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "公开资源不可用");
        }
    }

    public PublicDocument publicOutput(Document document, Map<String, String> paths, boolean absolute) {
        return PublicDocument.project(document, paths, origin, absolute, ApiErrorCode.NOT_FOUND);
    }

    @Override
    public void validatePublication(Document document) {
        var paths = new HashMap<String, String>();
        document.resources().forEach(resource -> paths.put(resource.key(), "#media"));
        PublicDocument.project(document, paths, origin, false, ApiErrorCode.VALIDATION_FAILED);
    }

    /** 业务视图决定媒体路径与来源字段；字节权限由媒体入口独立检查。 */
    @Override
    public List<DocumentResourceVo> resources(Document document, boolean manage) {
        // 1. 去重后一次读取整篇文章的图片和附件，数量增加不会增加数据库查询次数。
        var ids = document.resources().stream()
                .map(DocumentResource::assetId)
                .filter(Objects::nonNull)
                .collect(Collectors.toSet());
        var assetResourcesById = assetQueryService.findReady(ids, assetView(manage));
        return resources(document, manage, assetResourcesById);
    }

    private List<DocumentResourceVo> resources(Document document, boolean manage,
            Map<Long, AssetResourceData> assetResourcesById) {
        // 2. 当前可用性与版本资源状态分别投影；管理视图额外返回来源，但不提升权限。
        return document.resources().stream()
                .map(
                        r -> {
                            var assetResource = matchingAsset(r, assetResourcesById);
                            ResourceStatus status =
                                    assetResource == null && r.status() == ResourceStatus.READY
                                            ? ResourceStatus.FETCH_FAILED
                                            : r.status();
                            // 当前失效状态和来源可见性由此处决定；空资产字段交给生成映射统一处理。
                            return DocumentConvert.MAPPER.to(
                                    r, assetResource, status, manage ? r.originalUri() : null,
                                    manage ? resourceError(r, assetResource) : null);
                        })
                .toList();
    }

    private AssetResourceData matchingAsset(DocumentResource resource, Map<Long, AssetResourceData> assets) {
        // 非 READY 的引用仍保留诊断信息，不能因碰巧存在资产 ID 就生成可读链接。
        if (resource.status() != ResourceStatus.READY || resource.assetId() == null) {
            return null;
        }
        var asset = assets.get(resource.assetId());
        AssetUsage usage = resource.type() == ResourceType.IMAGE ? AssetUsage.IMAGE : AssetUsage.ATTACHMENT;
        return asset != null && asset.type() == usage.assetType() && asset.usage() == usage ? asset : null;
    }

    private AssetView assetView(boolean manage) {
        return manage ? AssetView.PRIVATE : AssetView.PUBLIC;
    }

    private static String resourceError(DocumentResource resource, AssetResourceData asset) {
        if (resource.status() == ResourceStatus.READY && asset == null) {
            return "已绑定的资源不存在或尚未就绪，请重新上传";
        }
        return resource.errorMessage();
    }

    @Override
    public List<DocumentResourceVo> resourcesWithoutPreview(Document document) {
        return document.resources().stream()
                .map(resource -> DocumentConvert.MAPPER.to(
                        resource, null, resource.status(), resource.originalUri(), resource.errorMessage()))
                .toList();
    }

    /** 展示 URL 和 ZIP 内路径都通过相同 AST 替换，不用字符串正则替换整篇 Markdown。 */
    public String markdown(Document document, Map<String, String> destinations) {
        return MarkdownProcessor.rewriteDestinations(
                document.content(),
                (uri, image) -> {
                    if (!uri.startsWith(DocumentResource.REFERENCE_PREFIX)) {
                        return uri;
                    }
                    return Objects.requireNonNullElse(
                            destinations.get(
                                    uri.substring(DocumentResource.REFERENCE_PREFIX.length())),
                            UNAVAILABLE_RESOURCE_DESTINATION);
                });
    }
}
