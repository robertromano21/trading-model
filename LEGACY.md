# Legacy Windows projects

The dashboard runs through `start-server.ps1`, `server/server.js`, and the Python engine. Builds or changes to the C# utilities below belong to a separate Visual Studio workflow.

| Project | Status |
| --- | --- |
| `GetPrices1/` | Standalone legacy C# project kept for historical reference. |
| `PriceUpload1/` | Legacy price uploader referenced by `prices.slnx`. |
| `Price upload/` | Separate legacy price-upload project. Current imports and history are handled by the Python engine. |
| `ADXUpdater/` | Desktop workbook utility referenced by `prices.slnx`. The dashboard's optional workbook update uses Python's Excel adapter. |

The Visual Studio projects remain in place for anyone who still uses them directly. Use the dashboard's Research & data and History screens for current market-data operations. Use the dashboard's ADX Summary and ADX history for calculations from SQLite. Excel is needed for workbook updates.
