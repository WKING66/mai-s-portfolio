package dev.amai.portfolio.portfolio.service.impl;

import dev.amai.portfolio.common.ContentListRequest;
import dev.amai.portfolio.portfolio.api.PublicPortfolioQuery;
import dev.amai.portfolio.portfolio.entity.vo.ProjectTagVo;
import dev.amai.portfolio.portfolio.entity.vo.PublicProjectVo;
import dev.amai.portfolio.portfolio.entity.vo.SiteProfileVo;
import dev.amai.portfolio.portfolio.entity.vo.TechTagVo;
import dev.amai.portfolio.portfolio.service.ProjectService;
import dev.amai.portfolio.portfolio.service.SiteProfileService;
import java.util.List;
import org.springframework.stereotype.Service;

/** 在公开视图上裁剪供问答使用的字段。项目查询固定使用发布视图。 */
@Service
public class PublicPortfolioQueryImpl implements PublicPortfolioQuery {
    private static final int PROJECT_LIMIT = 20;
    private static final int INTRO_LIMIT = 800;
    private static final int PROJECT_TEXT_LIMIT = 360;
    private static final int TAG_LIMIT = 12;
    private static final int LINK_LIMIT = 4;

    private final SiteProfileService siteProfileService;
    private final ProjectService projectService;

    public PublicPortfolioQueryImpl(SiteProfileService siteProfileService, ProjectService projectService) {
        this.siteProfileService = siteProfileService;
        this.projectService = projectService;
    }

    @Override
    public Profile profile() {
        SiteProfileVo profile = siteProfileService.profile();
        List<String> techStack = profile.techStack().stream()
                .limit(TAG_LIMIT)
                .map(TechTagVo::name)
                .toList();
        return new Profile(profile.displayName(), profile.headline(), clip(profile.intro(), INTRO_LIMIT),
                profile.githubUrl(), profile.email(), techStack);
    }

    @Override
    public List<Project> projects(String keyword) {
        var request = new ContentListRequest("PUBLIC", 1, PROJECT_LIMIT, null);
        request.setKeyword(keyword);
        return projectService.list(request).getItems().stream()
                .map(PublicProjectVo.class::cast)
                .map(PublicPortfolioQueryImpl::project)
                .toList();
    }

    private static Project project(PublicProjectVo card) {
        List<String> tags = card.tags().stream()
                .limit(TAG_LIMIT)
                .map(ProjectTagVo::name)
                .toList();
        List<Link> links = card.links().stream()
                .limit(LINK_LIMIT)
                .map(link -> new Link(link.type(), link.label(), link.url()))
                .toList();
        return new Project(card.slug(), card.title(), clip(card.summary(), PROJECT_TEXT_LIMIT),
                clip(card.contribution(), PROJECT_TEXT_LIMIT), clip(card.outcome(), PROJECT_TEXT_LIMIT),
                card.timeLabel(), tags, links);
    }

    private static String clip(String text, int limit) {
        if (text == null || text.codePointCount(0, text.length()) <= limit) {
            return text;
        }
        return text.substring(0, text.offsetByCodePoints(0, limit - 1)) + "…";
    }
}
