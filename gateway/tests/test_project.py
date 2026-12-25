"""Project-list pagination (cross-optimised from dsh-doubao-dock)."""
import unittest
from unittest.mock import patch

from doubao_gw import project


class ProjectListPaginationTests(unittest.TestCase):
    def test_follows_cursor_until_project_found(self):
        pages = [
            {"list_projects_downlink_body": {
                "projects": [{"project_id": "1", "name": "first", "status": 1}],
                "has_more": True, "next_cursor": "c2",
            }},
            {"list_projects_downlink_body": {
                "projects": [
                    {"project_id": "2", "name": "dsh-connect-doubao-plus", "status": 1},
                    {"project_id": "3", "name": "deleted", "status": 0},
                ],
            }},
        ]
        seen = []

        def fake_cmd(ident, cfg, path, cmd, key, body, timeout=15.0):
            seen.append(body)
            return pages[len(seen) - 1]

        with patch.object(project, "_im_cmd", side_effect=fake_cmd):
            rows = project.list_projects(None, {})

        self.assertEqual([r["name"] for r in rows], ["first", "dsh-connect-doubao-plus"])
        self.assertEqual(len(seen), 2)
        self.assertNotIn("cursor", seen[0])
        self.assertEqual(seen[1]["cursor"], "c2")

    def test_stops_on_repeated_cursor(self):
        page = {"list_projects_downlink_body": {
            "projects": [{"project_id": "1", "name": "first", "status": 1}],
            "has_more": True, "next_cursor": "same",
        }}
        with patch.object(project, "_im_cmd", return_value=page) as cmd:
            rows = project.list_projects(None, {})
        self.assertEqual(len(rows), 2)
        self.assertEqual(cmd.call_count, 2)


if __name__ == "__main__":
    unittest.main()
