package dev.amai.portfolio.agent.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import dev.amai.portfolio.agent.entity.SiteStaticTemplate;
import org.apache.ibatis.annotations.Mapper;

/** 管理确定性回复配置的持久化记录。 */
@Mapper
public interface SiteStaticTemplateMapper extends BaseMapper<SiteStaticTemplate> {}
