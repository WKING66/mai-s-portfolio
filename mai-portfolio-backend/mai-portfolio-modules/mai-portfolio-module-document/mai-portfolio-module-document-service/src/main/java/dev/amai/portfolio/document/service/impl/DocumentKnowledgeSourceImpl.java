package dev.amai.portfolio.document.service.impl;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.document.api.DocumentKnowledgeSource;
import dev.amai.portfolio.document.entity.domain.DocumentContentDO;
import dev.amai.portfolio.document.entity.domain.DocumentContentTagDO;
import dev.amai.portfolio.document.entity.domain.DocumentDO;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.document.mapper.DocumentContentMapper;
import dev.amai.portfolio.document.mapper.DocumentContentTagMapper;
import dev.amai.portfolio.document.mapper.DocumentMapper;
import dev.amai.portfolio.knowledge.api.KnowledgeSourceType;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;

/** 从文档主表读取授权状态，从正式正文槽位读取索引内容和标签，并使用文档主行锁协调写入。 */
@Service
public class DocumentKnowledgeSourceImpl implements DocumentKnowledgeSource {
    private final DocumentMapper documentMapper;

    private final DocumentContentMapper documentContentMapper;

    private final DocumentContentTagMapper documentContentTagMapper;

    /**
     * 装配文档、正式正文和标签的读取组件。
     *
     * @param documentMapper 文档主行 Mapper
     * @param documentContentMapper 文档内容槽位 Mapper
     * @param documentContentTagMapper 文档正文标签 Mapper
     */
    public DocumentKnowledgeSourceImpl(DocumentMapper documentMapper, DocumentContentMapper documentContentMapper,
                                       DocumentContentTagMapper documentContentTagMapper) {
        this.documentMapper = documentMapper;
        this.documentContentMapper = documentContentMapper;
        this.documentContentTagMapper = documentContentTagMapper;
    }

    /** {@inheritDoc} */
    @Override
    public KnowledgeSourceType sourceType() {
        return KnowledgeSourceType.DOCUMENT;
    }

    /** {@inheritDoc} */
    @Override
    public List<Long> sourceIds() {
        return documentMapper.selectList(Wrappers.<DocumentDO>lambdaQuery().select(DocumentDO::getId))
                .stream()
                .map(DocumentDO::getId)
                .toList();
    }

    /** {@inheritDoc} */
    @Override
    public Access access(long id) {
        var document = documentMapper.selectById(id);
        return document == null ? null : access(document);
    }

    /** {@inheritDoc} */
    @Override
    public List<Access> accessSnapshot() {
        return documentMapper.selectList(Wrappers.<DocumentDO>lambdaQuery()
                .select(DocumentDO::getId, DocumentDO::getPublishStatus, DocumentDO::getVisibilityLevel,
                        DocumentDO::getAiIndexEnabled))
                .stream()
                .map(this::access)
                .toList();
    }

    private Access access(DocumentDO document) {
        return new Access(document.getId(), document.getPublishStatus(), document.getVisibilityLevel(),
                document.getAiIndexEnabled());
    }

    /** {@inheritDoc} */
    @Override
    public boolean lock(long id) {
        return locked(id) != null;
    }

    private DocumentDO locked(long id) {
        return documentMapper.selectOne(Wrappers.<DocumentDO>lambdaQuery()
                .eq(DocumentDO::getId, id).last("FOR UPDATE"));
    }

    /** {@inheritDoc} */
    @Override
    public List<Formal> formalSnapshot(List<Long> ids) {
        if (ids.isEmpty()) {
            return List.of();
        }
        // 1. 批量读取所需文档的正式槽位，工作草稿不参与索引。
        var contents = documentContentMapper.selectList(Wrappers.<DocumentContentDO>lambdaQuery()
                .select(DocumentContentDO::getId, DocumentContentDO::getDocumentId, DocumentContentDO::getTitle,
                        DocumentContentDO::getSummary, DocumentContentDO::getContent)
                .in(DocumentContentDO::getDocumentId, ids)
                .eq(DocumentContentDO::getStage, ContentStage.PUBLISHED.code()));
        if (contents.isEmpty()) {
            return List.of();
        }
        // 2. 按正式内容 ID 批量读取标签，避免读入草稿标签。
        var contentIds = contents.stream()
                .map(DocumentContentDO::getId)
                .toList();
        var tags = documentContentTagMapper.selectList(Wrappers.<DocumentContentTagDO>lambdaQuery()
                .select(DocumentContentTagDO::getContentId, DocumentContentTagDO::getName)
                .in(DocumentContentTagDO::getContentId, contentIds))
                .stream()
                .collect(Collectors.groupingBy(DocumentContentTagDO::getContentId,
                        Collectors.mapping(DocumentContentTagDO::getName, Collectors.toList())));
        // 3. 将标签装配到对应的正式正文。
        return contents.stream()
                .map(content -> new Formal(content.getDocumentId(), content.getTitle(), content.getSummary(),
                        content.getContent(), tags.getOrDefault(content.getId(), List.of())))
                .toList();
    }

    /** {@inheritDoc} */
    @Override
    public Formal formal(long id) {
        var content = documentContentMapper.selectOne(Wrappers.<DocumentContentDO>lambdaQuery()
                .eq(DocumentContentDO::getDocumentId, id)
                .eq(DocumentContentDO::getStage, ContentStage.PUBLISHED.code()));
        return content == null ? null : new Formal(id, content.getTitle(), content.getSummary(),
                content.getContent(), documentContentTagMapper.selectList(Wrappers.<DocumentContentTagDO>lambdaQuery()
                        .select(DocumentContentTagDO::getName)
                        .eq(DocumentContentTagDO::getContentId, content.getId()))
                        .stream()
                        .map(DocumentContentTagDO::getName)
                        .toList());
    }
}
