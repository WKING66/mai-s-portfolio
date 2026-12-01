package dev.amai.portfolio.document.entity.domain;

import com.baomidou.mybatisplus.annotation.*;
import java.time.LocalDateTime;
import lombok.Getter;
import lombok.Setter;

//文档身份及统一写修订；草稿与正式正文由内容槽位表达。
@Getter
@Setter
@TableName("document")
public class DocumentDO {
    //文档 ID
    @TableId(type = IdType.AUTO)
    private Long id;

    //文档所属账号 ID
    private Long ownerId;

    //文档来源类型编码
    private Integer originType;

    //发布状态编码
    private Integer publishStatus;

    //可见性等级编码
    private Integer visibilityLevel;

    //是否启用 AI 索引
    private Boolean aiIndexEnabled;

    //当前写修订
    private Long revision;

    //首次创建的请求标识
    private String createRequestId;

    //首次创建的请求指纹
    private String createRequestHash;

    //最近一次已提交的写请求标识
    private String lastRequestId;

    //最近一次已提交的写请求指纹
    private String lastRequestHash;

    //创建时间
    private LocalDateTime createdAt;

    //更新时间
    private LocalDateTime updatedAt;
}
