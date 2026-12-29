from strictdoc.core.project_config import ProjectConfig


def create_config():
    return ProjectConfig(
        project_title="leadfair requirements",
        project_features=[
            "TABLE_SCREEN",
            "TRACEABILITY_SCREEN",
            "DEEP_TRACEABILITY_SCREEN",
            "PROJECT_STATISTICS_SCREEN",
            # The acceptance criteria link to the lines of the tests that cite them. render.sh copies the cited
            # test files with "@relation(..., scope=line)" markers (tools/trace/criteria-tests.ts).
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
