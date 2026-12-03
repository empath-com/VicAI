# Stage 1: Builder — compile C extensions
FROM public.ecr.aws/lambda/python:3.12 AS builder

# Install system build dependencies
RUN dnf -y install postgresql-devel gcc gcc-c++ libpq make

# Copy locked requirements and install to a clean target directory
# Build context is cdk/ (docker build -f text_generation/Dockerfile .)
COPY text_generation/requirements.txt ${LAMBDA_TASK_ROOT}
RUN pip install -r requirements.txt --no-cache-dir --target /install

# Stage 2: Runtime — slim image
FROM public.ecr.aws/lambda/python:3.12

ENV PYTHONUNBUFFERED=1

# Install only runtime shared libraries
RUN dnf -y install libpq && dnf clean all

# Copy compiled packages from builder
COPY --from=builder /install ${LAMBDA_TASK_ROOT}

# Copy application source
COPY text_generation/src/ ${LAMBDA_TASK_ROOT}
COPY shared/ ${LAMBDA_TASK_ROOT}/shared

# Set the CMD to your handler
CMD ["main.handler"]
