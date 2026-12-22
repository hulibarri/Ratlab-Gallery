# Gallery public pages

The live domain uses GitHub Pages with Jekyll. The home screen remains the standalone index.html used by the staging mirror. Run `python tools/build_pages.py` after changing its markup, CSS, navigation, policies or release copy. Commit index.html, the generated _layouts/gallery.html and any changed files in photos/records together. Never edit the generated layout directly. The existing drawing importer generates the records for each new drawing before publishing. For manual corrections to data/archive.json run the same command and commit the records.

Each public putter is keyed by its drawing date and the slot from its first photo. Keep those paths stable across corrections. The client loads data/archive.json to enhance an existing record. Direct entry retains the original image, title and price even when data cannot be loaded. Guides and policy pages use the same site layout. The Archive directory links every record so that discovery does not depend on scrolling. New sections need a unique entry in galleryPages and a matching screen in index.html.

## Release checks

1. Run the generator twice. The second run should introduce no additional changes.
2. Check the home screen, a drawing record, a second putter from the same drop, browser history, and reloading a shared URL. Compare the address, title, canonical and share image. Smoke test a guide and both policy links on the account screen.
3. Check that the public page at /putters/ includes a link for every entry. Confirm that /#login and old fragment links still work.
4. For the separate count function see tools/analytics/README.md. No change to the Vault worker is needed.
