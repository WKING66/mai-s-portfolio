package dev.amai.portfolio.document.component;

import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.asset.api.AssetQueryService;
import dev.amai.portfolio.document.api.DocumentResourcePreparationService;
import dev.amai.portfolio.document.config.DocumentProperties;
import dev.amai.portfolio.document.entity.domain.DocumentInputResource;
import dev.amai.portfolio.document.entity.domain.ResourceBinding;
import dev.amai.portfolio.document.entity.domain.DocumentResource;
import dev.amai.portfolio.document.entity.domain.PreparedDocument;
import dev.amai.portfolio.markdown.MarkdownProcessor;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.nio.charset.StandardCharsets;
import java.util.*;
import dev.amai.portfolio.document.enums.*;
import java.util.concurrent.TimeUnit;
import org.springframework.stereotype.Component;

/** 将正文中的资源地址归档为稳定引用；负责单次准备的编排与失败补偿。 */
@Component
public class DocumentResourceResolver implements DocumentResourcePreparationService {
    private final AssetFileService assetFileService;
    private final DocumentProperties documentProperties;
    private final DocumentResourceLoader documentResourceLoader;

    public DocumentResourceResolver(
            AssetFileService assetFileService,
            AssetQueryService assetQueryService,
            RemoteResourceFetcher remoteResourceFetcher,
            DocumentProperties documentProperties) {
        this.assetFileService = assetFileService;
        this.documentProperties = documentProperties;
        this.documentResourceLoader = new DocumentResourceLoader(
                assetFileService, assetQueryService, remoteResourceFetcher);
    }

    /**
     * previous 仅来自当前文档的草稿和正式正文，local 仅来自本次上传；返回的新增 Asset 集合用于失败补偿。
     * 缺失或抓取失败的资源保留在草稿中，不能静默删除正文引用。
     */
    @Override
    public PreparedDocument prepare(
            String content,
            Map<String, DocumentResource> previous,
            Map<String, DocumentInputResource> local,
            boolean remoteRightsConfirmed,
            long uploader) {
        return prepare(content, previous, local, remoteRightsConfirmed, uploader, null);
    }

    @Override
    public PreparedDocument prepareEditor(String content, Map<String, DocumentResource> previous,
            List<ResourceBinding> bindings, boolean rights, long uploader) {
        return prepare(content, new HashMap<>(previous), Map.of(), rights, uploader, bindings);
    }

    private PreparedDocument prepare(String content, Map<String, DocumentResource> previous,
            Map<String, DocumentInputResource> local, boolean remoteRightsConfirmed, long uploader,
            List<ResourceBinding> bindings) {
        // 1. 验证正文，创建仅属于本次调用的引用状态与共享抓取预算。
        validateContent(content);
        var context = new DocumentPreparationContext(
                previous, local, remoteRightsConfirmed, uploader,
                System.nanoTime()
                        + TimeUnit.MILLISECONDS.toNanos(documentProperties.getMaxFetchTotalMs()));
        try {
            if (bindings != null) {
                bind(content, previous, bindings, context);
            }
            // 2. 只处理真正的 AST 资源节点，不重排整篇正文或代码中的示例。
            var referenceResolver = new DocumentReferenceResolver(
                    context, documentResourceLoader, documentProperties);
            String normalized = MarkdownProcessor.rewriteDestinations(content, referenceResolver::resolve,
                    (target, value) -> target.startsWith(DocumentResource.REFERENCE_PREFIX)
                            && PublicDocument.sensitiveLabel(value));
            validateNormalizedContent(normalized);
            // 3. 返回稳定引用与新增资产快照，已知的单项失败继续留在资源状态中。
            return new PreparedDocument(normalized, context.resources(), context.newlyCreatedAssets());
        } catch (RuntimeException failure) {
            // todo 补偿走异步
            // 这次准备没有形成可保存结果，只清理本次新增且没有任何内容使用的文件；正文、草稿和编辑器先前上传的文件不受影响。
            assetFileService.discardUnbound(context.newlyCreatedAssets(), uploader);
            throw failure;
        }
    }

    /** 先检查整个引用集合，避免未引用的输入触发远程请求或资产读取。 */
    private void bind(String content, Map<String, DocumentResource> previous,
            List<ResourceBinding> bindings, DocumentPreparationContext context) {
        Map<String, ResourceType> required = new HashMap<>();
        MarkdownProcessor.rewriteDestinations(content, (uri, image) -> {
            if (!image && PublicDocument.navigationCandidate(uri)) {
                return uri;
            }
            if (!uri.startsWith(DocumentResource.REFERENCE_PREFIX)) {
                throw invalidBinding();
            }
            String key = uri.substring(DocumentResource.REFERENCE_PREFIX.length());
            ResourceType type = image ? ResourceType.IMAGE : ResourceType.ATTACHMENT;
            if (required.computeIfAbsent(key, ignored -> type) != type) {
                throw invalidBinding();
            }
            return uri;
        });
        if (required.size() > documentProperties.getMaxResources()) {
            throw invalidBinding();
        }
        previous.forEach((key, resource) -> required.remove(key, resource.type()));
        validateBindings(previous, required, bindings);
        for (ResourceBinding binding : bindings) {
            previous.put(binding.key(), materialize(binding, context));
        }
    }

    private void validateBindings(Map<String, DocumentResource> previous, Map<String, ResourceType> required,
            List<ResourceBinding> bindings) {
        for (ResourceBinding binding : bindings) {
            if (previous.containsKey(binding.key()) || required.remove(binding.key()) != binding.type()
                    || !validInput(binding)) {
                throw invalidBinding();
            }
        }
        if (!required.isEmpty()) {
            throw invalidBinding();
        }
    }

    private boolean validInput(ResourceBinding binding) {
        if ("UNRESOLVED".equals(binding.kind())) {
            return binding.uri() == null;
        }
        if (binding.hint() != null || binding.uri() == null) {
            return false;
        }
        return switch (binding.kind()) {
            case "ASSET" -> binding.uri().matches("asset://[1-9][0-9]*");
            case "REMOTE" -> binding.type() == ResourceType.IMAGE && binding.uri().matches("(?i)https?://.+");
            default -> false;
        };
    }

    private DocumentResource materialize(ResourceBinding binding, DocumentPreparationContext context) {
        if (binding.uri() != null) {
            return documentResourceLoader.load(binding.uri(), binding.type(), binding.key(), context);
        }
        String hint = binding.hint();
        return new DocumentResource(binding.key(), binding.type(), ResourceSource.LOCAL,
                hint != null && hint.matches("[\\p{L}\\d._ -]+") ? hint : null, null, ResourceStatus.INVALID,
                "来源已失效，请重新提供文件或地址");
    }

    private static ApiException invalidBinding() {
        return new ApiException(ApiErrorCode.VALIDATION_FAILED, "资源绑定与正文不一致");
    }

    /** 上传映射只规范化文件名键，不解码文件名、不读取服务器文件。 */
    @Override
    public String localPath(String uri) {
        return DocumentResourceLoader.localPath(uri);
    }

    private void validateContent(String content) {
        if (content == null || content.indexOf(0) >= 0
                || content.getBytes(StandardCharsets.UTF_8).length > documentProperties.getMaxContentBytes()) {
            throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "正文为空或超过限制");
        }
    }

    private void validateNormalizedContent(String content) {
        // 规范化后仅重新检查容量，不额外增加原实现没有的输入规则。
        if (content.getBytes(StandardCharsets.UTF_8).length > documentProperties.getMaxContentBytes()) {
            throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "规范化正文超过限制");
        }
    }
}
