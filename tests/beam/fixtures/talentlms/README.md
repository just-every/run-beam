# Northwind portal export

`northwind-portal.xlsx` is a synthetic Excel workbook for Northwind Cold Chain, using TalentLMS's **Account & Settings → Import - Export → Excel** portal export layout. The vendor describes the downloadable entity and relationship tabs and documents the column headings for those records. The fixture uses invented people on example.com. It does not contain a real tenant export.

- [TalentLMS portal export and field reference](https://help.talentlms.com/hc/en-us/articles/9651492281756-How-to-import-export-data-in-TalentLMS)
- [TalentLMS completion dates and statuses](https://help.talentlms.com/hc/en-us/articles/9651492232988-How-to-import-historical-completion-data-in-TalentLMS-for-courses-or-learning-paths)

The workbook includes 200 distinct eligible people, a duplicate learner row, a learner with no email, an administrator, two learners with a shared work email, archived course metadata, repeated rows, a completed enrollment whose learner has been deleted, an Excel date cell, a date with a UTC offset during a clock change, an ambiguous portal date, and an external Excel hyperlink with no bundled file. Group keys are empty.
