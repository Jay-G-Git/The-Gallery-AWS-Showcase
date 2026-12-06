# Alarms go to an SNS topic that emails var.alert_email. One dashboard shows usage, errors and health.

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# App log lines are JSON: {"type":"call","fn":"saveEntry","ok":true,"ms":412,"user":"..."}
resource "aws_cloudwatch_log_metric_filter" "calls" {
  name           = "${local.name}-calls"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.type = \"call\" }"
  metric_transformation {
    name       = "Calls"
    namespace  = "TheGallery"
    value      = "1"
    dimensions = { Function = "$.fn" }
    unit       = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "failed_calls" {
  name           = "${local.name}-failed-calls"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.type = \"call\" && $.ok IS FALSE }"
  metric_transformation {
    name          = "FailedCalls"
    namespace     = "TheGallery"
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "call_ms" {
  name           = "${local.name}-call-ms"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.type = \"call\" }"
  metric_transformation {
    name      = "CallDuration"
    namespace = "TheGallery"
    value     = "$.ms"
    unit      = "Milliseconds"
  }
}

resource "aws_cloudwatch_metric_alarm" "failed_calls" {
  alarm_name          = "${local.name}-app-errors"
  alarm_description   = "The staff app returned errors (see /ecs/${local.name}-app logs, type=call ok=false)"
  namespace           = "TheGallery"
  metric_name         = "FailedCalls"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "unhealthy" {
  alarm_name          = "${local.name}-app-down"
  alarm_description   = "No healthy app task behind the load balancer"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = { LoadBalancer = aws_lb.app.arn_suffix, TargetGroup = aws_lb_target_group.app.arn_suffix }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${local.name}-5xx"
  alarm_description   = "Server errors from the app"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.app.arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "memory" {
  alarm_name          = "${local.name}-memory-high"
  alarm_description   = "App memory above 85% for 10 minutes"
  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  dimensions          = { ClusterName = aws_ecs_cluster.main.name, ServiceName = aws_ecs_service.app.name }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 85
  comparison_operator = "GreaterThanThreshold"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_dashboard" "app" {
  dashboard_name = "the-gallery"
  dashboard_body = jsonencode({
    widgets = [
      { type = "metric", x = 0, y = 0, width = 12, height = 6, properties = {
        title   = "Staff app calls (by function)", region = var.region, stat = "Sum", period = 3600, view = "timeSeries", stacked = true
        metrics = [[{ expression = "SEARCH('{TheGallery,Function} MetricName=\"Calls\"', 'Sum', 3600)", id = "calls", label = "" }]]
      } },
      { type = "metric", x = 12, y = 0, width = 12, height = 6, properties = {
        title = "Failed calls and slow calls", region = var.region, period = 300, view = "timeSeries"
        metrics = [
          ["TheGallery", "FailedCalls", { stat = "Sum", label = "Failed calls" }],
          ["TheGallery", "CallDuration", { stat = "p90", label = "p90 duration (ms)", yAxis = "right" }],
        ]
      } },
      { type = "metric", x = 0, y = 6, width = 12, height = 6, properties = {
        title = "Load balancer", region = var.region, period = 300, view = "timeSeries"
        metrics = [
          ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum" }],
          ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum" }],
          ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "p90", yAxis = "right" }],
        ]
      } },
      { type = "metric", x = 12, y = 6, width = 12, height = 6, properties = {
        title = "Task CPU and memory (%)", region = var.region, period = 300, view = "timeSeries", stat = "Average"
        metrics = [
          ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.app.name],
          ["AWS/ECS", "MemoryUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.app.name],
        ]
      } },
      { type = "log", x = 0, y = 12, width = 24, height = 6, properties = {
        title = "Recent errors", region = var.region, view = "table"
        query = "SOURCE '${aws_cloudwatch_log_group.app.name}' | fields @timestamp, fn, user, error | filter type = 'call' and ispresent(error) | sort @timestamp desc | limit 50"
      } },
    ]
  })
}
