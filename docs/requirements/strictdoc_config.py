from strictdoc.core.project_config import ProjectConfig


def create_config():
    return ProjectConfig(
        project_title="leadfair requirements",
        project_features=[
            "TABLE_SCREEN",
            "TRACEABILITY_SCREEN",
            "DEEP_TRACEABILITY_SCREEN",
            "PROJECT_STATISTICS_SCREEN",
            # Requirements, test cases, criteria and architecture elements link to the code and the tests through
            # the "@relation" markers in the sources (docs/development.md). render.sh copies the files with markers.
            "REQUIREMENT_TO_SOURCE_TRACEABILITY",
        ],
        include_doc_paths=["docs/requirements/**"],
        include_source_paths=[
            "apps/**",
            "connectors/**",
            "eval/**",
            "packages/**",
            "tests/**",
            "tools/**",
        ],
    )
