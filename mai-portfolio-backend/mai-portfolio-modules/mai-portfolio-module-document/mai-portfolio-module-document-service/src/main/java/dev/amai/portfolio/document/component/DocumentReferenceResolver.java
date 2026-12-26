package dev.amai.portfolio.document.component;

import static dev.amai.portfolio.document.constant.DocumentPolicy.ASSET_REFERENCE_PREFIX;

import dev.amai.portfolio.document.config.DocumentProperties;
import dev.amai.portfolio.document.entity.domain.DocumentResource;
import dev.amai.portfolio.document.entity.domain.ResourceBinding;
import dev.amai.portfolio.document.enums.ResourceSource;
import dev.amai.portfolio.document.enums.ResourceStatus;
import dev.amai.portfolio.document.enums.ResourceType;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** 单次 Markdown 引用解析：选择归档范围、去重及复用历史引用；文件 IO 交给加载器。 */
final class DocumentReferenceResolver {
    private final Map<String, ResourceBinding> bindings = new HashMap<>();
    private final boolean editor;
    private final DocumentPreparationContext context;
    private final DocumentResourceLoader documentResourceLoader;
    private final DocumentProperties documentProperties;

    DocumentReferenceResolver(
            DocumentPreparationContext context,
            DocumentResourceLoader documentResourceLoader,
            DocumentProperties documentProperties, List<ResourceBinding> input) {
        editor = input != null;
        if (editor) {
            for (var item : input) {
                if (item.key() == null || !item.key().matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}")
                        || bindings.put(item.key(), item) != null || context.previousResource(item.key()) != null) {
                    throw invalidBinding();
                }
            }
        }
        this.context = context;
        this.documentResourceLoader = documentResourceLoader;
        this.documentProperties = documentProperties;
    }

    String resolve(String uri, boolean image) {
        // 1. 普通网络超链接和锚点保持原样，只归档真实资源引用。
        if (!shouldArchive(uri, image)) {
            return uri;
        }
        ResourceType type = image ? ResourceType.IMAGE : ResourceType.ATTACHMENT;
        String token = type + ":" + uri;
        DocumentResource resource = context.resolvedReference(token);
        if (resource != null) {
            return resource.reference();
        }
        // 2. 去重后才检查数量；必须先于任何新增抓取或上传。
        if (context.resourceCount() >= documentProperties.getMaxResources()) {
            throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "资源数量超过限制");
        }
        resource = previousResource(uri, type);
        if (resource == null) {
            resource = editor ? bind(uri, type)
                    : documentResourceLoader.load(uri, type, UUID.randomUUID().toString(), context);
        }
        // 3. 保留首次出现顺序，同一类型和地址只处理一次。
        context.rememberReference(token, resource);
        return resource.reference();
    }

    private DocumentResource previousResource(String uri, ResourceType type) {
        if (!uri.startsWith(DocumentResource.REFERENCE_PREFIX)) {
            return null;
        }
        DocumentResource previous = context.previousResource(
                uri.substring(DocumentResource.REFERENCE_PREFIX.length()));
        if (previous == null || previous.type() != type) {
            return null;
        }
        return previous;
    }

    private DocumentResource bind(String uri, ResourceType type) {
        if (!uri.startsWith(DocumentResource.REFERENCE_PREFIX)) {
            throw invalidBinding();
        }
        String key = uri.substring(DocumentResource.REFERENCE_PREFIX.length());
        var binding = bindings.remove(key);
        if (binding == null || binding.type() != type) {
            throw invalidBinding();
        }
        return resolveBinding(binding, key, type);
    }

    private DocumentResource resolveBinding(ResourceBinding binding, String key, ResourceType type) {
        // 撤销恢复未就绪资源时只有身份和类型，不推测历史地址或发起抓取。
        if (binding.assetId() == null && binding.remoteUrl() == null) {
            return new DocumentResource(key, type, ResourceSource.LOCAL, null, null,
                    ResourceStatus.INVALID, "资源尚未就绪，请重新提供文件或地址");
        }
        if (binding.assetId() != null && binding.remoteUrl() == null) {
            return documentResourceLoader.load(ASSET_REFERENCE_PREFIX + binding.assetId(), type, key, context);
        }
        if (isRemoteImageBinding(binding, type)) {
            return documentResourceLoader.load(binding.remoteUrl(), type, key, context);
        }
        throw invalidBinding();
    }

    private static boolean isRemoteImageBinding(ResourceBinding binding, ResourceType type) {
        return binding.assetId() == null
                && type == ResourceType.IMAGE
                && binding.remoteUrl() != null
                && binding.remoteUrl().matches("(?i)https?://.+");
    }

    void verifyConsumed() {
        if (!bindings.isEmpty()) {
            throw invalidBinding();
        }
    }

    private ApiException invalidBinding() {
        return new ApiException(ApiErrorCode.VALIDATION_FAILED, "资源绑定缺失、重复或与正文不匹配");
    }

    private static boolean shouldArchive(String uri, boolean image) {
        return image
                || uri.startsWith(DocumentResource.REFERENCE_PREFIX)
                || uri.startsWith(ASSET_REFERENCE_PREFIX)
                || !uri.startsWith("/") && !uri.isBlank() && !uri.startsWith("#") && !uri.matches("(?i)^[a-z][a-z0-9+.-]*:.*");
    }
}
