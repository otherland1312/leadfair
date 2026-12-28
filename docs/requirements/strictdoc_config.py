from strictdoc.core.project_config import ProjectConfig


def create_config():
    return ProjectConfig(
        project_title="LeadFair requirements",
        project_features=[
            "TABLE_SCREEN",
            "TRACEABILITY_SCREEN",
            "DEEP_TRACEABILITY_SCREEN",
            "PROJECT_STATISTICS_SCREEN",
        ],
        include_doc_paths=["docs/requirements/**"],
    )
