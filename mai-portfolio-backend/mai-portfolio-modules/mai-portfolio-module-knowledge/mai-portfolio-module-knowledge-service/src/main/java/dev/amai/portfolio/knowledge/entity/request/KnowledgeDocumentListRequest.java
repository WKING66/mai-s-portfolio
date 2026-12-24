package dev.amai.portfolio.knowledge.entity.request;

import dev.amai.portfolio.common.PageRequest;
import dev.amai.portfolio.document.enums.DocumentPublishStatus;
import dev.amai.portfolio.document.enums.DocumentVisibilityLevel;
import dev.amai.portfolio.knowledge.entity.vo.KnowledgeAdminView.IndexStatus;
import jakarta.validation.constraints.Size;
import lombok.Getter;
import lombok.Setter;

/** 文档索引列表的筛选项。省略任一项时不施加对应筛选。 */
@Getter
@Setter
public class KnowledgeDocumentListRequest extends PageRequest {
    @Size(max = 50)
    private String keyword;

    private DocumentVisibilityLevel visibilityLevel;

    private DocumentPublishStatus publishStatus;

    private IndexStatus indexStatus;
}
