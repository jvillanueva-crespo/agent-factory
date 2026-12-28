## Factory

<!-- Configuration for /factory. Adjust the values to your project.
     Do not touch it while the factory is working: changing it invalidates the prompt cache.
     IMPL_COPY: files the build needs that are not in git (e.g. local.properties), separated by commas; the checks copy
     them. Put them also in .worktreeinclude, one per line, so that the implementer gets them. Never secrets. -->

- BASE_BRANCH: main
- BUILD: mvn -q -B -DskipTests compile
- TEST: mvn -q -B test
- LINT:
- SMOKE:
- TEST_REPORT: target/surefire-reports/*.xml
- MUTATION:
- MUTATION_REPORT:
- MUTATION_THRESHOLD: 70
- PROTECTED:
- REVIEW:
- IMPL_COPY:
- MAX_PARALLEL: 3
- SIZE_S: 2,3
- SIZE_M: 5,8
