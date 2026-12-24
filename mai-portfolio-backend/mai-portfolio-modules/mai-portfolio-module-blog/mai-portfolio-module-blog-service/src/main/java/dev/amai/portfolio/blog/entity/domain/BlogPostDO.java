package dev.amai.portfolio.blog.entity.domain;

import com.baomidou.mybatisplus.annotation.*;
import java.time.LocalDateTime;
import lombok.Getter;
import lombok.Setter;

//博客渠道属性。读取时可附带文档授权状态用于兼容现有响应。
@Getter
@Setter
@TableName("blog_post")
public class BlogPostDO {
    //博客记录 ID
    @TableId(type = IdType.AUTO)
    private Long id;

    //关联的文档 ID
    private Long documentId;

    //公开阅读使用的文章标识
    @TableField(updateStrategy = FieldStrategy.ALWAYS)
    private String slug;

    //关联文档的发布状态编码，读取时附带
    @TableField(exist = false)
    private Integer publishStatus;

    //关联文档的可见性等级编码，读取时附带
    @TableField(exist = false)
    private Integer visibilityLevel;

    //是否允许访客下载
    private Integer allowVisitorDownload;

    //累计公开浏览量
    private Long viewCount;

    //博客发布时间
    private LocalDateTime publishedAt;

    //创建时间
    private LocalDateTime createdAt;

    //更新时间
    private LocalDateTime updatedAt;
}
